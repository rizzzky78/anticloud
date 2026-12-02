"use client";

import * as React from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import * as D from "@/components/ui/dialog";
import * as V from "@/components/ui/drawer";

/**
 * Drop-in replacement for the `components/ui/dialog` exports: a centered
 * dialog from `md` up, a bottom-sheet drawer on phones. Same names, same
 * props, so a dialog switches over by changing only its import path.
 */

const MobileContext = React.createContext(false);

function Dialog(props: React.ComponentProps<typeof D.Dialog>) {
  const isMobile = useIsMobile();
  return (
    <MobileContext.Provider value={isMobile}>
      {isMobile ? (
        <V.Drawer repositionInputs={false} {...props} />
      ) : (
        <D.Dialog {...props} />
      )}
    </MobileContext.Provider>
  );
}

function DialogTrigger(props: React.ComponentProps<typeof D.DialogTrigger>) {
  return React.useContext(MobileContext) ? (
    <V.DrawerTrigger {...props} />
  ) : (
    <D.DialogTrigger {...props} />
  );
}

function DialogClose(props: React.ComponentProps<typeof D.DialogClose>) {
  return React.useContext(MobileContext) ? (
    <V.DrawerClose {...props} />
  ) : (
    <D.DialogClose {...props} />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton,
  ...props
}: React.ComponentProps<typeof D.DialogContent>) {
  if (!React.useContext(MobileContext)) {
    return (
      <D.DialogContent
        className={cn("max-h-[calc(100dvh-2rem)] overflow-y-auto", className)}
        showCloseButton={showCloseButton}
        {...props}
      >
        {children}
      </D.DialogContent>
    );
  }
  // Desktop-only sizing (sm:max-w-*, max-h) is irrelevant inside a sheet.
  // Content declared with `p-0` pads its own sections, so only the safe area
  // is added there.
  const selfPadded = /(^|\s)p-0(\s|$)/.test(className ?? "");
  return (
    <V.DrawerContent
      {...(props as React.ComponentProps<typeof V.DrawerContent>)}
      className="max-h-[92dvh]"
    >
      <div
        className={cn(
          "grid min-h-0 gap-5 overflow-y-auto overscroll-contain pb-[max(1rem,env(safe-area-inset-bottom))] text-left",
          !selfPadded && "px-4 pt-4",
          stripDesktopSizing(className),
        )}
      >
        {children}
      </div>
    </V.DrawerContent>
  );
}

// Width caps, fixed heights and paddings meant for the centered dialog would
// squeeze the full-width sheet, so they are dropped on mobile.
function stripDesktopSizing(className?: string) {
  if (!className) return className;
  return className
    .split(/\s+/)
    .filter(
      (c) =>
        !/^(sm:|md:|lg:)?(max-w-|w-|max-h-|h-|p-|px-|py-|pt-|pb-|overflow-)/.test(
          c,
        ),
    )
    .join(" ");
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <D.DialogHeader className={cn("text-left", className)} {...props} />;
}

function DialogFooter({
  className,
  ...props
}: React.ComponentProps<typeof D.DialogFooter>) {
  const isMobile = React.useContext(MobileContext);
  return (
    <D.DialogFooter
      className={cn(isMobile && "[&_button]:h-11 [&_button]:w-full", className)}
      {...props}
    />
  );
}

function DialogTitle(props: React.ComponentProps<typeof D.DialogTitle>) {
  return React.useContext(MobileContext) ? (
    <V.DrawerTitle {...props} />
  ) : (
    <D.DialogTitle {...props} />
  );
}

function DialogDescription(
  props: React.ComponentProps<typeof D.DialogDescription>,
) {
  return React.useContext(MobileContext) ? (
    <V.DrawerDescription {...props} />
  ) : (
    <D.DialogDescription {...props} />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
};
