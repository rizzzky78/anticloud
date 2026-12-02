import { cn } from "@/lib/utils";

interface PageHeaderProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  icon?: React.ReactNode;
  /** Right-aligned controls; they wrap under the title on narrow screens. */
  actions?: React.ReactNode;
  /** Rendered above the title (e.g. breadcrumbs). */
  eyebrow?: React.ReactNode;
  className?: string;
}

/** The one heading block every app page starts with. */
export function PageHeader({
  title,
  description,
  icon,
  actions,
  eyebrow,
  className,
}: PageHeaderProps) {
  return (
    <div
      className={cn(
        "flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4",
        className,
      )}
    >
      <div className="flex min-w-0 flex-col gap-1">
        {eyebrow}
        <h1 className="flex min-w-0 items-center gap-2 text-xl font-semibold tracking-tight text-balance sm:text-2xl">
          {icon && (
            <span className="shrink-0 text-primary [&_svg]:size-5 sm:[&_svg]:size-6">
              {icon}
            </span>
          )}
          <span className="min-w-0 break-words">{title}</span>
        </h1>
        {description && (
          <p className="max-w-prose text-sm text-pretty text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">
          {actions}
        </div>
      )}
    </div>
  );
}
