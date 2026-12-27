import { env } from "@/lib/env";
import { SignInForm } from "./sign-in-form";

export default function SignInPage() {
  return <SignInForm allowSignUp={env.ALLOW_SIGNUP} />;
}
