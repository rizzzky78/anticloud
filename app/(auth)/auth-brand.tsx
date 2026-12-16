import Image from "next/image";

/** Wordmark + tagline shown above the auth cards (sign-up, two-factor). */
export function AuthBrand() {
  return (
    <div className="mb-6 flex flex-col items-center gap-3 text-center sm:mb-8">
      <Image
        src="/brand/wordmark.png"
        alt="Anticloud"
        width={1066}
        height={256}
        priority
        className="h-10 w-auto drop-shadow-[0_6px_24px_rgba(26,115,232,0.45)]"
      />
      <p className="text-sm text-white/70">Secure file management platform</p>
    </div>
  );
}
