import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * `Email/get` answers the `headers` property (RFC 8621 §4.1.3) from the stored fields: clients
 * that build their message list from it (MailCraft) showed every row blank. In-memory SQLite.
 */
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-jmap-headers-test-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDb } from "./src/db/index.ts";
			export { emailGet, loadMessages, threadGet } from "./src/lib/jmap/emails.ts";
			export { loadAttachmentsByMessage } from "./src/lib/jmap/email-objects.ts";
			export { processRequest } from "./src/lib/jmap/processor.ts";
		`,
		resolveDir: root,
		sourcefile: "jmap-headers-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});

const { SqliteDatabase, applyMigrations, getDb, emailGet, loadMessages, threadGet, loadAttachmentsByMessage, processRequest } = await import(
	pathToFileURL(join(outDir, "entry.mjs")).href
);

const MAILBOX = "mbx_test";
async function fixture(t) {
	const database = new SqliteDatabase(":memory:");
	await applyMigrations(database, join(root, "drizzle/migrations"));
	t.after(() => database.db.close());
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('one', 'admin', 'one.test', 'zone-one', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, use_all_domains, type, disabled, created_at) VALUES
			('${MAILBOX}', 'admin', 'one', 'support', 'Support', 1, 'personal', 0, 1);
	`);
	const env = { DB: database };
	const ctx = {
		env,
		db: getDb(env),
		auth: { userId: "admin", email: "owner@one.test", scopes: ["jmap"], mailboxIds: null, user: { id: "admin", email: "owner@one.test", role: "admin" } },
		accountId: "admin",
		origin: "http://test",
		createdIds: {},
	};
	return { database, ctx };
}


test("Email/get answers headers from the stored fields, Bcc left out", async (t) => {
	const { database, ctx } = await fixture(t);
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, cc_addr, bcc_addr, reply_to, subject, provider_message_id, in_reply_to, status, read, starred, created_at)
		VALUES ('msg_h', 'admin', '${MAILBOX}', 'inbound', 'Kim Lee <kim@one.test>', 'support@one.test', 'pat@one.test', 'hidden@one.test', 'replies@one.test', 'Bundle [M-1042]', '<abc@one.test>', 'prev@one.test', 'received', 0, 0, 1765000000);
	`);
	const result = await emailGet(ctx, { ids: ["msg_h"], properties: ["id", "headers"] });
	const headers = result.list[0].headers;
	const named = Object.fromEntries(headers.map((h) => [h.name, h.value]));
	assert.deepEqual(Object.keys(named), ["Date", "From", "To", "Cc", "Reply-To", "Subject", "Message-ID", "In-Reply-To"]);
	assert.equal(named.Subject, " Bundle [M-1042]");
	assert.equal(named.From, " Kim Lee <kim@one.test>");
	assert.equal(named["In-Reply-To"], " <prev@one.test>");
	assert.ok(!("Bcc" in named), "a received copy carries no Bcc");
	assert.ok(headers.every((h) => typeof h.value === "string" && h.value.startsWith(" ")), "raw form, as the message would have it");
});

test("Email/get leaves out headers it has nothing for", async (t) => {
	const { database, ctx } = await fixture(t);
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, starred, created_at)
		VALUES ('msg_bare', 'admin', '${MAILBOX}', 'inbound', 'a@one.test', 'support@one.test', 'received', 0, 0, 2);
	`);
	const result = await emailGet(ctx, { ids: ["msg_bare"], properties: ["headers"] });
	assert.deepEqual(result.list[0].headers.map((h) => h.name), ["Date", "From", "To"]);
});
