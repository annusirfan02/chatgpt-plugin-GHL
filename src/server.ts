import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { parse } from "csv-parse/sync";
import { bulkImport, checkConnection, type ContactInput, type GhlConfig } from "./ghl.js";
import { authRouter, requireUser } from "./auth.js";

const PORT = Number(process.env.PORT ?? 3000);
const MAX_CONTACTS = Number(process.env.MAX_CONTACTS_PER_CALL ?? 500);
// The word/phrase you type in Claude or ChatGPT to kick off an import.
const TRIGGER = (process.env.TRIGGER_KEYWORD ?? "GHL import").trim();

// Label each import in GHL's Source field with the Google email of who sent it (set TRACK_IMPORTER=false to turn off).
const TRACK_IMPORTER = (process.env.TRACK_IMPORTER ?? "true").toLowerCase() !== "false";

const INSTRUCTIONS =
  `Trigger keyword: "${TRIGGER}". Whenever the user's message contains "${TRIGGER}" (any capitalisation), ` +
  `treat everything else in that message (pasted list, table, CSV or attached file) as contacts to import into GoHighLevel. ` +
  `BEFORE importing, always ask the user exactly one question: "Do you want any tag applied to this list? ` +
  `If yes, type the tag(s); if no, just say no." Skip the question only if the user already said in this request which tags to use or that they want no tags. ` +
  `If they give tags, pass them in "tags"; if they say no, pass an empty "tags" list. Always set "asked_about_tags": true once they've answered. ` +
  `Then call ghl_import_contacts_csv (for CSV/spreadsheet text) or ghl_import_contacts (for anything else). ` +
  `Pull out names, emails, phones and companies from free-form text yourself. ` +
  `If the list (including a Google Sheet or spreadsheet) has an Industry or Business Type column, always pass it as each contact's "industry" ` +
  `(or keep the column in the CSV); it is saved to the GHL custom field "Industry/Business Type". ` +
  `If the list has more than ${MAX_CONTACTS} contacts, send it in batches using the same tags. ` +
  `If "${TRIGGER}" is typed with no list, ask the user to paste or attach one. ` +
  `Afterwards, report the created/updated/failed/skipped counts, the tags applied (or "no tags"), and the reason for any problem rows.`;

function ghlConfig(): GhlConfig {
  const token = process.env.GHL_API_TOKEN;
  const locationId = process.env.GHL_LOCATION_ID;
  if (!token || !locationId) throw new Error("Server is missing GHL_API_TOKEN or GHL_LOCATION_ID.");
  return { token, locationId, concurrency: Number(process.env.GHL_CONCURRENCY ?? 5) };
}

const contactSchema = z.object({
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  name: z.string().optional().describe("Full name, if first/last are not split"),
  email: z.string().optional(),
  phone: z.string().optional().describe("Prefer E.164, e.g. +15551234567"),
  companyName: z.string().optional(),
  address1: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional().describe("2-letter country code, e.g. US"),
  website: z.string().optional(),
  source: z.string().optional(),
  tags: z.array(z.string()).optional().describe("Extra per-contact tags"),
  industry: z
    .string()
    .optional()
    .describe('Value from the list\'s Industry / Business Type column. Saved to the GHL custom field "Industry/Business Type".'),
});

// Map common CSV header spellings onto GHL fields.
const HEADER_MAP: Record<string, keyof ContactInput> = {
  firstname: "firstName", first: "firstName", fname: "firstName", givenname: "firstName",
  lastname: "lastName", last: "lastName", lname: "lastName", surname: "lastName",
  name: "name", fullname: "name", contactname: "name",
  email: "email", emailaddress: "email", mail: "email",
  phone: "phone", phonenumber: "phone", mobile: "phone", cell: "phone", mobilephone: "phone",
  company: "companyName", companyname: "companyName", business: "companyName", businessname: "companyName", organization: "companyName",
  address: "address1", address1: "address1", street: "address1",
  city: "city", state: "state", province: "state",
  zip: "postalCode", zipcode: "postalCode", postalcode: "postalCode", postcode: "postalCode",
  country: "country", website: "website", url: "website", source: "source",
  tags: "tags", tag: "tags",
  industry: "industry", businesstype: "industry", industrybusinesstype: "industry", industrytype: "industry",
  industrybusiness: "industry", typeofbusiness: "industry", businessindustry: "industry",
};

function csvToContacts(csv: string): ContactInput[] {
  const rows: Record<string, string>[] = parse(csv, { columns: true, skip_empty_lines: true, trim: true, bom: true });
  return rows.map((row) => {
    const c: ContactInput = {};
    for (const [header, value] of Object.entries(row)) {
      const key = HEADER_MAP[header.toLowerCase().replace(/[^a-z0-9]/g, "")];
      if (!key || !value) continue;
      if (key === "tags") c.tags = value.split(/[;,|]/).map((t) => t.trim()).filter(Boolean);
      else (c as any)[key] = value;
    }
    return c;
  });
}

function toolResult(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function toolError(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const TAG_QUESTION =
  'Not imported yet. First ask the user: "Do you want any tag applied to this list? If yes, type the tag(s); if no, just say no." ' +
  'Then call this tool again with their tags (or an empty list for no tags) and asked_about_tags set to true.';

async function runImport(user: string, contacts: ContactInput[], tags: string[], askedAboutTags: boolean) {
  if (!askedAboutTags) return toolError(TAG_QUESTION);
  if (contacts.length === 0) return toolError("No contacts found in the list.");
  if (contacts.length > MAX_CONTACTS)
    return toolError(`List has ${contacts.length} contacts; the limit per call is ${MAX_CONTACTS}. Split it into batches.`);
  const cleanTags = tags.map((t) => t.trim()).filter(Boolean);
  const labelled = TRACK_IMPORTER
    ? contacts.map((c) => (c.source ? c : { ...c, source: `AI import (${user})` }))
    : contacts;
  const { summary, results } = await bulkImport(ghlConfig(), labelled, cleanTags);
  // Keep the response compact: full detail only for problems.
  const problems = results.filter((r) => r.status === "failed" || r.status === "skipped");
  console.log(`[import] user=${user} tags=${JSON.stringify(cleanTags)} ${JSON.stringify(summary)}`);
  return toolResult({ importedBy: user, tagsApplied: cleanTags.length ? cleanTags : "no tags", summary, problems });
}

const tagsParam = z
  .array(z.string())
  .describe("Tags the user asked for after being asked 'Do you want any tag applied to this list?'. Empty list if they said no.");
const askedParam = z
  .boolean()
  .describe("true only after the user has answered the tag question (or already said which tags / no tags in their request).");

const writeAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

function buildServer(user: string) {
  const server = new McpServer({ name: "ghl-bulk-import", version: "1.2.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "ghl_import_contacts",
    {
      title: "Bulk import contacts to GoHighLevel",
      description:
        `Bulk create or update (upsert) contacts in the user's GoHighLevel (GHL) sub-account. ` +
        `Use this when the user's message contains the trigger keyword "${TRIGGER}" together with a list of contacts ` +
        `(pasted text, table or file). Before calling, ask the user whether they want any tag applied to the list. ` +
        `Each contact needs an email or phone. Existing contacts are updated, not duplicated.`,
      inputSchema: {
        contacts: z.array(contactSchema).min(1).describe("The contacts to import"),
        tags: tagsParam,
        asked_about_tags: askedParam,
      },
      annotations: writeAnnotations,
    },
    async ({ contacts, tags, asked_about_tags }) => {
      try {
        return await runImport(user, contacts, tags, asked_about_tags);
      } catch (e: any) {
        return toolError(String(e?.message ?? e));
      }
    },
  );

  server.registerTool(
    "ghl_import_contacts_csv",
    {
      title: "Bulk import a CSV list to GoHighLevel",
      description:
        `Same as ghl_import_contacts, but takes raw CSV text with a header row (e.g. First Name, Last Name, Email, Phone, Company). ` +
        `Use this when the user types the trigger keyword "${TRIGGER}" with a pasted or uploaded CSV/spreadsheet. ` +
        `Before calling, ask the user whether they want any tag applied to the list.`,
      inputSchema: {
        csv: z.string().min(1).describe("CSV text including the header row"),
        tags: tagsParam,
        asked_about_tags: askedParam,
      },
      annotations: writeAnnotations,
    },
    async ({ csv, tags, asked_about_tags }) => {
      try {
        return await runImport(user, csvToContacts(csv), tags, asked_about_tags);
      } catch (e: any) {
        return toolError(String(e?.message ?? e));
      }
    },
  );

  server.registerTool(
    "ghl_check_connection",
    {
      title: "Check GoHighLevel connection",
      description: "Verify the server can reach the configured GoHighLevel sub-account.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      try {
        return toolResult(await checkConnection(ghlConfig()));
      } catch (e: any) {
        return toolError(String(e?.message ?? e));
      }
    },
  );

  // Shows up as a selectable prompt/command in clients that support MCP prompts (e.g. Claude's "+" menu).
  server.registerPrompt(
    "ghl-import",
    {
      title: TRIGGER,
      description: "Import a list of contacts into GoHighLevel",
      argsSchema: { list: z.string().describe("Paste the contact list or CSV") },
    },
    ({ list }) => ({
      messages: [{ role: "user", content: { type: "text", text: `${TRIGGER}\n\n${list}` } }],
    }),
  );

  return server;
}

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: false }));

app.get("/", (_req, res) => res.send("GHL bulk import MCP server is running."));

app.use(authRouter());

// One universal link for everyone: https://<host>/mcp. Each person signs in with Google
// when they add the connector, and every import is labelled with their email.
app.post("/mcp", async (req, res) => {
  const user = requireUser(req, res);
  if (!user) return;

  // Stateless: a fresh server + transport per request.
  const server = buildServer(user.email);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent)
      res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});

const methodNotAllowed = (_req: express.Request, res: express.Response) =>
  res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed" }, id: null });
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

// On Vercel the platform runs the exported app; elsewhere we start our own listener.
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Trigger keyword: "${TRIGGER}"`);
    console.log(`MCP server listening on port ${PORT} at /mcp (Google sign-in)`);
  });
}

export default app;
