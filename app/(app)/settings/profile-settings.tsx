"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { errorMessage } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { z } from "zod";
import { authClient } from "@/lib/auth-client";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Spinner } from "@/components/ui/spinner";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { AvatarUploader } from "@/components/avatar-uploader";
import { SETTINGS_CARD_CLASS } from "./settings-section";

const profileSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters"),
  username: z
    .string()
    .min(3, "Username must be at least 3 characters")
    .max(30, "Username must be at most 30 characters")
    .regex(
      /^[a-zA-Z0-9_.]+$/,
      "Letters, numbers, dots, and underscores only",
    )
    .optional(),
});

export interface ProfileUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  createdAt: Date | string;
  username?: string | null;
  role?: string | null;
}

function getInitials(n: string) {
  return n
    .split(" ")
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

/** Editable public profile (picture, name, username). */
function ProfileCard({ user }: { user: ProfileUser }) {
  const router = useRouter();
  const [name, setName] = useState(user.name || "");
  const [username, setUsername] = useState(user.username || "");
  const [errors, setErrors] = useState<{ name?: string; username?: string }>({});
  const [updating, setUpdating] = useState(false);

  // Re-sync when the session reloads with fresh values (e.g. after saving).
  if (useChanged(user.name, user.username)) {
    setName(user.name || "");
    setUsername(user.username || "");
  }

  const isUsernameChanged = username !== (user.username || "");
  const isDirty = name !== (user.name || "") || isUsernameChanged;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    // An unchanged username is not checked: accounts without one can still save their name.
    const parsed = profileSchema.safeParse({
      name,
      username: isUsernameChanged ? username : undefined,
    });
    if (!parsed.success) {
      const fieldErrors: typeof errors = {};
      parsed.error.issues.forEach((issue) => {
        const path = issue.path[0] as keyof typeof errors;
        fieldErrors[path] = issue.message;
      });
      setErrors(fieldErrors);
      return;
    }

    setUpdating(true);
    const toastId = toast.loading("Updating profile...");

    try {
      // The username plugin extends update-user with a validated, uniqueness-
      // checked `username` field, so both fields go in one request.
      const updates: { name?: string; username?: string } = {};
      if (name !== user.name) updates.name = name;
      if (isUsernameChanged) updates.username = username;

      if (Object.keys(updates).length > 0) {
        const { error } = await authClient.updateUser(updates);
        if (error) throw new Error(errorMessage(error, "Failed to update profile"));
      }

      toast.success("Profile updated successfully!", { id: toastId });
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err, "Failed to update profile"), { id: toastId });
    } finally {
      setUpdating(false);
    }
  };

  return (
    <Card size="sm" className={SETTINGS_CARD_CLASS}>
      <CardHeader>
        <CardTitle className="text-base">
          <h3>Public profile</h3>
        </CardTitle>
        <CardDescription>
          How you appear to people you share files and folders with.
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-5">
        <AvatarUploader
          image={user.image}
          name={user.name}
          initials={getInitials(user.name)}
        />

        <Separator />

        <form id="profile-form" onSubmit={handleSubmit} noValidate>
          <FieldGroup className="gap-5 @xl/main:grid @xl/main:grid-cols-2">
            <Field data-invalid={!!errors.name}>
              <FieldLabel htmlFor="name">Full name</FieldLabel>
              <Input placeholder="Your full name"
                id="name"
                autoComplete="name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={updating}
                aria-invalid={!!errors.name}
                aria-describedby={errors.name ? "name-error" : undefined}
              />
              <FieldError id="name-error">{errors.name}</FieldError>
            </Field>

            <Field data-invalid={!!errors.username}>
              <FieldLabel htmlFor="username">Username</FieldLabel>
              <Input placeholder="e.g. jane.doe"
                id="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                disabled={updating}
                aria-invalid={!!errors.username}
                aria-describedby={
                  errors.username ? "username-error" : "username-hint"
                }
              />
              {errors.username ? (
                <FieldError id="username-error">{errors.username}</FieldError>
              ) : (
                <FieldDescription id="username-hint" className="text-xs">
                  3–30 letters, numbers, dots or underscores.
                </FieldDescription>
              )}
            </Field>
          </FieldGroup>
        </form>
      </CardContent>

      <CardFooter className="justify-end gap-2 border-t border-border/80">
        {isDirty && !updating && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-sm:h-10"
            onClick={() => {
              setName(user.name || "");
              setUsername(user.username || "");
              setErrors({});
            }}
          >
            Discard
          </Button>
        )}
        <Button
          type="submit"
          form="profile-form"
          size="sm"
          disabled={updating || !isDirty}
          className="min-w-28 max-sm:h-10 max-sm:flex-1"
        >
          {updating ? (
            <>
              <Spinner className="size-3.5" /> Saving…
            </>
          ) : (
            "Save changes"
          )}
        </Button>
      </CardFooter>
    </Card>
  );
}

/** Read-only facts about the account. */
function AccountDetailsCard({ user }: { user: ProfileUser }) {
  const rows: { label: string; value: React.ReactNode; hint?: string }[] = [
    {
      label: "Email address",
      value: <span className="break-all">{user.email}</span>,
      hint: "Cannot be changed.",
    },
    {
      label: "Role",
      value: (
        <Badge className="border-transparent bg-primary/10 font-semibold text-primary uppercase">
          {user.role || "VIEWER"}
        </Badge>
      ),
      hint: "Managed by administrators.",
    },
    {
      label: "Member since",
      value: new Date(user.createdAt).toLocaleDateString(undefined, {
        year: "numeric",
        month: "long",
        day: "numeric",
      }),
    },
    {
      label: "User ID",
      value: (
        <span className="block truncate font-mono text-xs" title={user.id}>
          {user.id}
        </span>
      ),
    },
  ];

  return (
    <Card size="sm" className={SETTINGS_CARD_CLASS}>
      <CardHeader>
        <CardTitle className="text-base">
          <h3>Account details</h3>
        </CardTitle>
        <CardDescription>Information managed by your organization.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="divide-y divide-border/80 rounded-lg border border-border/80">
          {rows.map((row) => (
            <div
              key={row.label}
              className="flex flex-col gap-1 px-3.5 py-3 @xl/main:grid @xl/main:grid-cols-[11rem_minmax(0,1fr)] @xl/main:items-center @xl/main:gap-4"
            >
              <dt className="text-xs font-medium text-muted-foreground @xl/main:text-sm">
                {row.label}
              </dt>
              <dd className="flex min-w-0 flex-col gap-0.5 text-sm text-foreground">
                <span className="min-w-0">{row.value}</span>
                {row.hint && (
                  <span className="text-xs text-muted-foreground">{row.hint}</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

export function ProfileSettings({ user }: { user: ProfileUser }) {
  return (
    <>
      <ProfileCard user={user} />
      <AccountDetailsCard user={user} />
    </>
  );
}
