import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { authenticateApiKey, requireScope } from "@/lib/api/auth";
import { getDb } from "@/db";
import { messages, users } from "@/db/schema";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";

/**
 * GET /api/v1/messages/:messageId — one message, in the same shape as a row of GET /api/v1/messages.
 * Needs the `read` scope. The same access rules as the list: a mailbox-scoped key sees only its mailboxes,
 * and the key's user must be able to read the message's mailbox. Anything else is a 404, so ids cannot be probed.
 */
export async function GET(request: Request, { params }: { params: Promise<{ messageId: string }> }) {
	const env = getEnv();
	const auth = await authenticateApiKey(env, request.headers.get("authorization"));
	if (!auth || !requireScope(auth.scopes, "read")) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}
	const { messageId } = await params;
	const notFound = () => NextResponse.json({ error: "Message not found" }, { status: 404 });
	if (!messageId || messageId.length > 200) return notFound();

	const db = getDb(env);
	const [user] = await db.select().from(users).where(eq(users.id, auth.userId)).limit(1);
	if (!user || user.disabled) {
		return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	}
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message) return notFound();
	if (message.mailboxId) {
		if (auth.mailboxIds && !auth.mailboxIds.includes(message.mailboxId)) return notFound();
		const access = await getMailboxAccessLevel(db, user, message.mailboxId);
		if (!access?.canRead) return notFound();
	} else if (auth.mailboxIds || message.userId !== auth.userId) {
		return notFound();
	}
	return NextResponse.json({ message });
}
