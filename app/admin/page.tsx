import type { Metadata } from "next";
import { headers } from "next/headers";
import { authenticateAdminRequest } from "@/lib/access-control";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Admin Access",
  robots: { index: false, follow: false },
};

/**
 * Protected server-rendered administrative surface.
 * Independently enforces authentication and admin role authorization on the server
 * (defense-in-depth alongside Edge Middleware).
 */
export default async function AdminPage() {
  const reqHeaders = await headers();
  const auth = await authenticateAdminRequest(reqHeaders);

  if (!auth.authenticated || !auth.authorized) {
    return (
      <main className="mx-auto max-w-xl px-6 py-28 text-center">
        <h1 className="font-display text-2xl font-bold text-foreground">
          {auth.status === 403 ? "Access Forbidden" : "Authentication Required"}
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          This administrative route enforces deny-by-default server-side authorization.
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-3xl px-6 py-28">
      <h1 className="font-display text-3xl font-bold text-foreground">
        Administrative Console
      </h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Authenticated principal: <code>{auth.principal.sub}</code> ({auth.principal.role})
      </p>
    </main>
  );
}
