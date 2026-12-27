import Link from "next/link";
import { env } from "@/lib/env";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { AuthBrand } from "../auth-brand";
import { SignUpForm } from "./sign-up-form";

export default function SignUpPage() {
  if (env.ALLOW_SIGNUP) return <SignUpForm />;
  return (
    <>
      <AuthBrand />
      <Card className="w-full max-w-lg border-white/10 bg-white/5 ring-white/10 shadow-2xl backdrop-blur-xl supports-[backdrop-filter]:bg-white/5">
        <CardHeader>
          <CardTitle className="text-xl sm:text-2xl" role="heading" aria-level={1}>
            Registration is closed
          </CardTitle>
          <CardDescription>
            New accounts are created by an administrator. Ask yours for access.
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button asChild className="w-full">
            <Link href="/sign-in">Go to sign in</Link>
          </Button>
        </CardFooter>
      </Card>
    </>
  );
}
