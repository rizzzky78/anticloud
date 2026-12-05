"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { LogOut, Settings } from "lucide-react";
import { useSession, signOut } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Spinner } from "@/components/ui/spinner";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import { PageHeader } from "@/components/page-header";
import { AccountSecurity } from "@/components/account-security";
import { GoogleDriveSettings } from "@/components/google-drive-settings";
import { ThemePalettePicker } from "@/components/theme-palette-picker";
import { SettingsNav } from "./settings-nav";
import { SETTINGS_CARD_CLASS, SettingsSection } from "./settings-section";
import { ProfileSettings, type ProfileUser } from "./profile-settings";
import {
  SETTINGS_SECTIONS,
  resolveSettingsSection,
  type SettingsSectionId,
} from "./settings-sections";

export function SettingsLoading() {
  return (
    <div
      className="flex min-h-[300px] flex-1 items-center justify-center"
      role="status"
    >
      <Spinner className="size-8 text-primary" />
      <span className="sr-only">Loading settings…</span>
    </div>
  );
}

function SignOutCard() {
  const router = useRouter();
  const [isSigningOut, setIsSigningOut] = useState(false);

  const handleSignOut = async () => {
    setIsSigningOut(true);
    try {
      await signOut();
      toast.success("Signed out successfully");
      router.push("/sign-in");
      router.refresh();
    } catch {
      toast.error("Failed to sign out");
      setIsSigningOut(false);
    }
  };

  return (
    <Card size="sm" className={`${SETTINGS_CARD_CLASS} py-0`}>
      <Item className="rounded-none border-0 px-5 py-4">
        <ItemMedia variant="icon" className="size-9 rounded-lg bg-destructive/10 text-destructive">
          <LogOut />
        </ItemMedia>
        <ItemContent className="min-w-48">
          <ItemTitle>Sign out of this device</ItemTitle>
          <ItemDescription>
            End your current session. You can sign back in at any time.
          </ItemDescription>
        </ItemContent>
        <ItemActions className="max-sm:w-full">
          <Button
            variant="destructive"
            size="sm"
            onClick={handleSignOut}
            disabled={isSigningOut}
            className="gap-2 max-sm:h-10 max-sm:w-full"
          >
            {isSigningOut ? (
              <>
                <Spinner className="size-3.5" /> Signing out…
              </>
            ) : (
              <>
                <LogOut className="size-3.5" /> Sign out
              </>
            )}
          </Button>
        </ItemActions>
      </Item>
    </Card>
  );
}

function AppearanceCard() {
  return (
    <Card size="sm" className={SETTINGS_CARD_CLASS}>
      <CardHeader>
        <CardTitle className="text-base">
          <h3>Theme</h3>
        </CardTitle>
        <CardDescription>
          Pick a color mode, then a palette for each of light and dark. With
          System, the app follows your device and uses the matching palette.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ThemePalettePicker />
      </CardContent>
    </Card>
  );
}

export function SettingsView() {
  const { data: session, isPending: sessionLoading } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const active: SettingsSectionId = resolveSettingsSection(searchParams);
  const section = SETTINGS_SECTIONS.find((s) => s.id === active)!;

  // Move focus to the new section heading when the user switches sections, so
  // keyboard and screen-reader users land on the content they asked for.
  const previous = useRef(active);
  useEffect(() => {
    if (previous.current === active) return;
    previous.current = active;
    document
      .getElementById(`settings-${active}-title`)
      ?.focus({ preventScroll: true });
  }, [active]);

  // Redirect outside render; pushing during render is a side effect.
  useEffect(() => {
    if (!sessionLoading && !session) router.replace("/sign-in");
  }, [sessionLoading, session, router]);

  if (sessionLoading) return <SettingsLoading />;
  if (!session) return null;

  const raw = session.user as typeof session.user & {
    username?: string | null;
    role?: string | null;
    twoFactorEnabled?: boolean | null;
  };
  const user: ProfileUser = {
    id: raw.id,
    name: raw.name,
    email: raw.email,
    image: raw.image,
    createdAt: raw.createdAt,
    username: raw.username,
    role: raw.role,
  };

  return (
    <div className="flex w-full min-w-0 flex-1 flex-col gap-4 sm:gap-6">
      <PageHeader
        icon={<Settings />}
        title="Settings"
        description="Manage your profile, appearance, security and connected services."
      />

      <div className="flex min-w-0 flex-col gap-5 @3xl/main:grid @3xl/main:grid-cols-[13rem_minmax(0,1fr)] @3xl/main:items-start @3xl/main:gap-8 @5xl/main:grid-cols-[15rem_minmax(0,1fr)] @5xl/main:gap-10">
        <SettingsNav active={active} />

        <SettingsSection key={active} section={section}>
          {active === "profile" && <ProfileSettings user={user} />}

          {active === "appearance" && <AppearanceCard />}

          {active === "security" && (
            <>
              <AccountSecurity
                twoFactorEnabled={!!raw.twoFactorEnabled}
                currentSessionToken={session.session?.token ?? null}
              />
              <SignOutCard />
            </>
          )}

          {/* Also handles the `?drive=` result of the Google consent round-trip. */}
          {active === "integrations" && <GoogleDriveSettings />}
        </SettingsSection>
      </div>
    </div>
  );
}
