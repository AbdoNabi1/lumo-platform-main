import { redirect } from "next/navigation";
import type { CurrentUser } from "@/components/app-shell";
import { readSession } from "./session";
export async function getCurrentUser(): Promise<CurrentUser> {
  const session = await readSession();
  if (session === null) redirect("/login");
  const name = session.email ?? session.principalId;
  return { name, role: "Platform admin", initials: name.slice(0, 2).toUpperCase() };
}
