import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as store from "./db.js";

const fmt = (cents: number, ccy: string) =>
  `${(cents / 100).toFixed(2)} ${ccy}`;

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

/** Build a fresh MCP server bound to the calling Poke user. */
function buildServer(userId: string): McpServer {
  const server = new McpServer({ name: "poke-split", version: "0.1.0" });

  server.tool(
    "create_group",
    "Create a new expense-splitting group. Returns a join code to share with friends (they must install this recipe, then join with the code).",
    {
      group_name: z.string().min(1).describe("Name of the group, e.g. 'Lisbon trip'"),
      currency: z.string().length(3).default("EUR").describe("ISO currency code"),
      your_name: z.string().min(1).describe("Display name of the user creating the group"),
    },
    async ({ group_name, currency, your_name }) => {
      const g = store.createGroup(group_name, currency, userId, your_name);
      return text(
        `Group "${g.name}" created (${g.currency}). Join code: ${g.code}. ` +
        `Tell friends to install this recipe and say "join group ${g.code}".`
      );
    }
  );

  server.tool(
    "join_group",
    "Join an existing group using its join code.",
    {
      code: z.string().min(4).describe("The group join code, e.g. 'K7M2PQ'"),
      your_name: z.string().min(1).describe("Display name of the joining user"),
    },
    async ({ code, your_name }) => {
      const g = store.joinGroup(code, userId, your_name);
      const names = store.members(g.id).map((m) => m.display_name).join(", ");
      return text(`Joined "${g.name}". Members: ${names}.`);
    }
  );

  server.tool(
    "my_groups",
    "List the groups the current user belongs to.",
    {},
    async () => {
      const gs = store.groupsForUser(userId);
      if (!gs.length) return text("No groups yet. Create one with create_group.");
      return text(gs.map((g) => `• ${g.name} [${g.code}] — ${g.member_count} members, ${g.currency}`).join("\n"));
    }
  );

  server.tool(
    "add_expense",
    "Record an expense in a group. By default the current user paid and it is split equally among all members.",
    {
      code: z.string().describe("Group join code"),
      description: z.string().min(1).describe("What it was for, e.g. 'Dinner at Casa Mono'"),
      amount: z.number().positive().describe("Total amount in major units, e.g. 84.50"),
      payer_name: z.string().optional().describe("Display name of who paid, if not the current user"),
      split_among: z.array(z.string()).optional()
        .describe("Display names to split among. Omit to split among everyone."),
    },
    async ({ code, description, amount, payer_name, split_among }) => {
      const g = store.requireMembership(code, userId);
      const ms = store.members(g.id);
      const byName = new Map(ms.map((m) => [m.display_name.toLowerCase(), m.user_id]));

      let paidBy = userId;
      if (payer_name) {
        const id = byName.get(payer_name.toLowerCase());
        if (!id) throw new Error(`No member named "${payer_name}" in ${g.name}.`);
        paidBy = id;
      }

      let participants = ms.map((m) => m.user_id);
      if (split_among?.length) {
        participants = split_among.map((n) => {
          const id = byName.get(n.toLowerCase());
          if (!id) throw new Error(`No member named "${n}" in ${g.name}.`);
          return id;
        });
      }

      const cents = Math.round(amount * 100);
      const shares = store.equalShares(cents, participants);
      store.addExpense(g.id, description, cents, paidBy, shares);
      return text(
        `Added "${description}" — ${fmt(cents, g.currency)} paid by ${store.nameOf(g.id, paidBy)}, ` +
        `split among ${participants.length} people (${fmt(Math.floor(cents / participants.length), g.currency)} each).`
      );
    }
  );

  server.tool(
    "get_balances",
    "Show who owes what in a group (net balances).",
    { code: z.string().describe("Group join code") },
    async ({ code }) => {
      const g = store.requireMembership(code, userId);
      const net = store.netBalances(g.id);
      const lines = [...net].map(([uid, cents]) => {
        const name = store.nameOf(g.id, uid);
        if (cents > 0) return `• ${name} is owed ${fmt(cents, g.currency)}`;
        if (cents < 0) return `• ${name} owes ${fmt(-cents, g.currency)}`;
        return `• ${name} is settled up`;
      });
      return text(`Balances for "${g.name}":\n${lines.join("\n")}`);
    }
  );

  server.tool(
    "settle_up",
    "Get the minimal list of transfers that settles all debts in a group.",
    { code: z.string().describe("Group join code") },
    async ({ code }) => {
      const g = store.requireMembership(code, userId);
      const plan = store.settlementPlan(g.id);
      if (!plan.length) return text(`"${g.name}" is fully settled. 🎉`);
      const lines = plan.map(
        (t) => `• ${store.nameOf(g.id, t.from)} → ${store.nameOf(g.id, t.to)}: ${fmt(t.cents, g.currency)}`
      );
      return text(`To settle "${g.name}":\n${lines.join("\n")}`);
    }
  );

  server.tool(
    "list_expenses",
    "List recent expenses in a group.",
    {
      code: z.string().describe("Group join code"),
      limit: z.number().int().min(1).max(50).default(10),
    },
    async ({ code, limit }) => {
      const g = store.requireMembership(code, userId);
      const rows = store.listExpenses(g.id, limit);
      if (!rows.length) return text(`No expenses yet in "${g.name}".`);
      const lines = rows.map(
        (r) => `• ${r.description} — ${fmt(r.amount_cents, g.currency)} (paid by ${r.paid_by_name}, ${r.created_at})`
      );
      return text(lines.join("\n"));
    }
  );

  return server;
}

// ---- HTTP wiring (stateless Streamable HTTP, one server instance per request) ----
const app = express();
app.use(express.json());

const API_KEY = process.env.API_KEY; // optional shared secret; Poke sends it as Bearer

app.post("/mcp", async (req, res) => {
  try {
    if (API_KEY) {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${API_KEY}`) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
    }
    const userId = (req.headers["x-poke-user-id"] as string) ?? "anonymous";
    const server = buildServer(userId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
    });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.status(500).json({ error: "internal error" });
  }
});

// Stateless mode: reject session-based GET/DELETE politely
app.get("/mcp", (_req, res) => res.status(405).set("Allow", "POST").send());
app.delete("/mcp", (_req, res) => res.status(405).set("Allow", "POST").send());
app.get("/healthz", (_req, res) => res.send("ok"));

// Malformed JSON bodies are rejected by express.json() before reaching the handler.
app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && "body" in (err as any)) {
    res.status(400).json({ error: "invalid JSON" });
    return;
  }
  next(err);
});

const PORT = Number(process.env.PORT ?? 3000);
app.listen(PORT, () => console.log(`poke-split MCP listening on :${PORT}/mcp`));
