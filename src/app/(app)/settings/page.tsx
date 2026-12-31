import { SavedSignaturePanel } from "@/components/settings/saved-signature-panel";
import { OrganizationSettings } from "@/components/settings/organization-settings";
import { SettingsShell } from "@/components/settings/settings-shell";
import { UpdatesPanel } from "@/components/settings/updates-panel";
import { isAdminUser } from "@/lib/auth/admin";
import { accountClosureBlock } from "@/lib/account";
import { getAuthSession } from "@/lib/auth/server";
import { readSsoConfig } from "@/lib/auth/sso";
import { hasConfirmedEmail, readSignature } from "@/lib/saved-signature";
import { toOrganizationSettingsView } from "@/lib/organization-settings";
import {
  getSettings,
  readStoredSettings,
  resolveSettings,
} from "@/lib/settings";
import { userHasPassword, usesTwoFactor } from "@/lib/sign-in-security";
import { getUpdateStatus } from "@/lib/software-update";

export default async function SettingsPage() {
  const session = await getAuthSession();
  const signatureAccount =
    session && hasConfirmedEmail(session.user) ? session.user.id : null;
  const [isAdmin, settings, closureBlockedReason, hasPassword, signature] =
    await Promise.all([
      session ? isAdminUser(session.user.id) : false,
      getSettings(),
      session ? accountClosureBlock(session.user).catch(() => null) : null,
      session ? userHasPassword(session.user.id) : false,
      signatureAccount
        ? readSignature(signatureAccount).catch(() => null)
        : null,
    ]);
  const sso = readSsoConfig();

  return (
    <div className="space-y-8">
      <SettingsShell
        closureBlockedReason={closureBlockedReason}
        initialProfile={{
          email: session?.user.email ?? "",
          fullName: session?.user.name ?? "",
        }}
        twoFactor={{
          enabled: session ? usesTwoFactor(session.user) : false,
          hasPassword,
          required: settings.requireTwoFactor,
          ssoProviderName: sso?.name ?? null,
        }}
      />
      {signatureAccount ? (
        <SavedSignaturePanel initialSignature={signature} />
      ) : null}
      {isAdmin ? (
        <OrganizationSettings
          // Read fresh, not from the short-lived cache, so the form never
          // shows a value that was just replaced.
          initialSettings={toOrganizationSettingsView(
            resolveSettings(await readStoredSettings()),
          )}
        />
      ) : null}
      {isAdmin ? <UpdatesPanel initialStatus={getUpdateStatus(null)} /> : null}
    </div>
  );
}
