"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { z } from "zod";
import { signIn } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  AlertCircleIcon,
  ArrowRightIcon,
  AtSignIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  HardDriveIcon,
  Link2Icon,
  LockKeyholeIcon,
  ShieldCheckIcon,
} from "lucide-react";

const schema = z.object({
  credential: z.string().trim().min(1, "Email or username is required"),
  password: z.string().min(1, "Password is required"),
});

type FormErrors = Partial<Record<keyof z.infer<typeof schema>, string>>;
type FormAlert = { title: string; description: string };

const FEATURES = [
  {
    icon: HardDriveIcon,
    title: "Self-hosted storage",
    body: "Every upload lives on infrastructure you run — not someone else's cloud.",
  },
  {
    icon: Link2Icon,
    title: "Sharing on your terms",
    body: "Links with passwords, one-time codes, view limits, expiry and instant revoke.",
  },
  {
    icon: ShieldCheckIcon,
    title: "Hardened access",
    body: "Two-factor sign-in, rate limiting and a full audit trail of activity.",
  },
];

export function SignInForm({ allowSignUp }: { allowSignUp: boolean }) {
  const router = useRouter();
  const [credential, setCredential] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const [formAlert, setFormAlert] = useState<FormAlert | null>(null);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});
    setFormAlert(null);

    const parsed = schema.safeParse({ credential, password });
    if (!parsed.success) {
      const fieldErrors: FormErrors = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof FormErrors;
        if (!fieldErrors[key]) fieldErrors[key] = issue.message;
      }
      setErrors(fieldErrors);
      return;
    }

    setLoading(true);
    const id = parsed.data.credential;
    const { data, error } = await (id.includes("@")
      ? signIn.email({ email: id, password })
      : signIn.username({ username: id, password }));

    // Accounts with 2FA get a pending session; finish on the verification page.
    if (!error && data && "twoFactorRedirect" in data && data.twoFactorRedirect) {
      router.push("/two-factor");
      return;
    }

    if (error) {
      setLoading(false);
      if (error.status === 429) {
        setFormAlert({
          title: "Too many attempts",
          description: error.message || "Please wait a few minutes before trying again.",
        });
      } else if (error.status === 403 && error.message) {
        setFormAlert({ title: "Sign in blocked", description: error.message });
      } else {
        setFormAlert({
          title: "Couldn't sign you in",
          description: "Check your email or username and password, then try again.",
        });
      }
      return;
    }

    // Keep the spinner up while the app shell loads.
    router.push("/files");
    router.refresh();
  };

  const trackCapsLock = (e: React.KeyboardEvent<HTMLInputElement>) =>
    setCapsLock(e.getModifierState("CapsLock"));

  return (
    <div className="grid w-full max-w-5xl overflow-hidden rounded-[2rem] border border-white/10 bg-black/35 shadow-2xl ring-1 ring-white/5 backdrop-blur-2xl lg:grid-cols-[1.05fr_1fr]">
      {/* Brand panel — desktop only */}
      <section className="relative hidden flex-col justify-between gap-12 overflow-hidden border-r border-white/10 p-10 lg:flex xl:p-12">
        <div aria-hidden className="pointer-events-none absolute -top-32 -left-24 size-96 rounded-full bg-primary/25 blur-3xl" />
        <div aria-hidden className="pointer-events-none absolute -right-24 -bottom-40 size-96 rounded-full bg-indigo-500/20 blur-3xl" />

        <Image
          src="/brand/wordmark.png"
          alt="Anticloud"
          width={1066}
          height={256}
          priority
          className="relative h-10 w-auto self-start drop-shadow-[0_6px_24px_rgba(26,115,232,0.45)]"
        />

        <div className="relative">
          <h2 className="text-3xl font-semibold tracking-tight text-balance text-white xl:text-4xl">
            Your files, on your own ground.
          </h2>
          <p className="mt-3 max-w-md text-pretty text-white/65">
            A secure file manager that keeps storage, sharing and access under your control.
          </p>

          <ul className="mt-10 grid gap-5">
            {FEATURES.map(({ icon: Icon, title, body }) => (
              <li key={title} className="flex gap-4">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-white/10 text-primary ring-1 ring-white/15">
                  <Icon className="size-5" />
                </span>
                <div>
                  <p className="font-medium text-white">{title}</p>
                  <p className="text-sm text-white/60">{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <p className="relative text-xs text-white/45">
          Secure file management platform
        </p>
      </section>

      {/* Form panel */}
      <section className="flex flex-col justify-center px-6 py-10 sm:px-12 sm:py-14">
        <div className="mx-auto w-full max-w-sm">
          <Image
            src="/brand/wordmark.png"
            alt="Anticloud"
            width={1066}
            height={256}
            priority
            className="mx-auto mb-10 h-9 w-auto drop-shadow-[0_6px_24px_rgba(26,115,232,0.45)] lg:hidden"
          />

          <h1 className="text-2xl font-semibold tracking-tight text-white sm:text-3xl">
            Sign in
          </h1>
          <p className="mt-2 text-sm text-white/60">
            Welcome back — use your email or username to reach your files.
          </p>

          <form onSubmit={handleSubmit} noValidate aria-busy={loading} className="mt-8 grid gap-5">
            {formAlert && (
              <Alert variant="destructive">
                <AlertCircleIcon />
                <AlertTitle>{formAlert.title}</AlertTitle>
                <AlertDescription>{formAlert.description}</AlertDescription>
              </Alert>
            )}

            <Field data-invalid={!!errors.credential}>
              <FieldLabel htmlFor="credential">Email or Username</FieldLabel>
              <InputGroup>
                <InputGroupAddon>
                  <AtSignIcon />
                </InputGroupAddon>
                <InputGroupInput
                  id="credential"
                  type="text"
                  placeholder="you@example.com"
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus
                  aria-invalid={!!errors.credential}
                  value={credential}
                  onChange={(e) => setCredential(e.target.value)}
                />
              </InputGroup>
              <FieldError>{errors.credential}</FieldError>
            </Field>

            <Field data-invalid={!!errors.password}>
              <FieldLabel htmlFor="password">Password</FieldLabel>
              <InputGroup>
                <InputGroupAddon>
                  <LockKeyholeIcon />
                </InputGroupAddon>
                <InputGroupInput
                  id="password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  aria-invalid={!!errors.password}
                  aria-describedby={capsLock ? "caps-lock-hint" : undefined}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={trackCapsLock}
                  onKeyUp={trackCapsLock}
                  onBlur={() => setCapsLock(false)}
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton
                    size="icon-xs"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                    aria-pressed={showPassword}
                    onClick={() => setShowPassword((v) => !v)}
                  >
                    {showPassword ? <EyeOffIcon /> : <EyeIcon />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
              {capsLock && (
                <p id="caps-lock-hint" className="text-xs text-amber-300">
                  Caps Lock is on
                </p>
              )}
              <FieldError>{errors.password}</FieldError>
            </Field>

            <Button type="submit" size="lg" className="mt-2 w-full" disabled={loading}>
              {loading ? (
                <>
                  <Spinner />
                  Signing in…
                </>
              ) : (
                <>
                  Sign in
                  <ArrowRightIcon />
                </>
              )}
            </Button>
          </form>

          <div className="my-6 flex items-center gap-3 text-xs text-white/45">
            <span className="h-px flex-1 bg-white/10" />
            or
            <span className="h-px flex-1 bg-white/10" />
          </div>

          {/* Anonymous browsing: PUBLIC files only, no account needed. */}
          <Button asChild variant="outline" size="lg" className="w-full">
            <Link href="/public">
              <GlobeIcon />
              Continue as guest
            </Link>
          </Button>

          {allowSignUp && (
            <p className="mt-8 text-center text-sm text-white/60">
              Don&apos;t have an account?{" "}
              <Link
                href="/sign-up"
                className="font-medium text-primary underline-offset-4 hover:underline"
              >
                Sign up
              </Link>
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
