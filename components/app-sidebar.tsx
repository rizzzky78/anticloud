"use client";

import * as React from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname, useSearchParams } from "next/navigation";

import { NavMain } from "@/components/nav-main";
import { NavSecondary } from "@/components/nav-secondary";
import { NavUser } from "@/components/nav-user";
import { UploadDialog } from "@/components/upload-dialog";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarGroupContent,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import {
  FolderIcon,
  SearchIcon,
  BellIcon,
  UsersIcon,
  Trash2Icon,
  BriefcaseIcon,
  ShieldAlertIcon,
  Settings2Icon,
  UploadIcon,
  FileBraces,
  Share2Icon,
  UsersRoundIcon,
  StarIcon,
  ClockIcon,
  HardDriveIcon,
  GlobeIcon,
  LogInIcon,
  UserPlusIcon,
} from "lucide-react";

interface AppSidebarUser {
  id?: string;
  name: string;
  email: string;
  image?: string | null;
  role?: string | null;
}

const adminNavItems = [
  { title: "Users & Roles", url: "/admin/users", icon: <UsersIcon /> },
  { title: "Recycle Bin", url: "/admin/recycle-bin", icon: <Trash2Icon /> },
  { title: "Jobs", url: "/admin/jobs", icon: <BriefcaseIcon /> },
  { title: "Quarantine", url: "/admin/quarantine", icon: <ShieldAlertIcon /> },
  { title: "Audit", url: "/admin/audit", icon: <FileBraces /> },
];

export function AppSidebar({
  user,
  ...props
}: React.ComponentProps<typeof Sidebar> & {
  /** null = guest (public pages): same layout, sign-in-only parts disabled or hidden. */
  user: AppSidebarUser | null;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [isUploadOpen, setIsUploadOpen] = React.useState(false);
  const { isMobile, setOpenMobile } = useSidebar();

  // The mobile sidebar is an off-canvas sheet: close it once a link navigates.
  React.useEffect(() => {
    setOpenMobile(false);
  }, [pathname, searchParams, setOpenMobile]);

  const currentUser = user;

  const isGuest = !currentUser;
  const isAdmin =
    currentUser?.role === "ADMIN" || currentUser?.role === "SUPERADMIN";

  const currentFolderPath = searchParams.get("folderPath") ?? "/";

  const navMain = [
    { title: "Files", url: "/files", icon: <FolderIcon /> },
    { title: "Recent", url: "/recent", icon: <ClockIcon /> },
    { title: "Starred", url: "/starred", icon: <StarIcon /> },
    { title: "Shared", url: "/shared", icon: <Share2Icon /> },
    { title: "Groups", url: "/groups", icon: <UsersRoundIcon /> },
    { title: "Search", url: "/search", icon: <SearchIcon /> },
    { title: "Notifications", url: "/notifications", icon: <BellIcon /> },
    { title: "Recycle Bin", url: "/trash", icon: <Trash2Icon /> },
    { title: "Storage", url: "/storage", icon: <HardDriveIcon /> },
  ].map((item) => ({ ...item, disabled: isGuest }));
  navMain.push({ title: "Public files", url: "/public", icon: <GlobeIcon />, disabled: false });

  return (
    <>
      <Sidebar collapsible="icon" {...props}>
        <SidebarHeader className="gap-4 pt-[max(0.5rem,env(safe-area-inset-top))]">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                asChild
                tooltip="Anticloud"
                className="data-[slot=sidebar-menu-button]:p-1.5!"
              >
                <Link href={isGuest ? "/public" : "/files"}>
                  <Image src="/brand/logo-mark.png" alt="" width={20} height={20} className="size-5! rounded-[5px]" />
                  <span className="text-base font-semibold">Anticloud</span>
                </Link>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>

          <SidebarMenu className="px-2 py-1 group-data-[collapsible=icon]:px-0">
            <SidebarMenuItem>
              {/* Pill button when expanded; icon button with tooltip when collapsed. */}
              <SidebarMenuButton
                tooltip="Upload file"
                disabled={isGuest}
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  setIsUploadOpen(true);
                }}
                className="h-12 cursor-pointer justify-center gap-2.5 rounded-full border border-border bg-card px-5 text-sm font-semibold text-card-foreground shadow-sm hover:bg-muted group-data-[collapsible=icon]:rounded-lg"
              >
                <UploadIcon className="size-4.5" />
                <span>Upload File</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent>
          <NavMain items={navMain} />

          {isAdmin && (
            <SidebarGroup>
              <SidebarGroupLabel>Admin</SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {adminNavItems.map((item) => (
                    <SidebarMenuItem key={item.title}>
                      <SidebarMenuButton
                        asChild
                        className="h-11 md:h-9"
                        tooltip={item.title}
                        isActive={
                          pathname === item.url ||
                          pathname.startsWith(item.url + "/")
                        }
                      >
                        <Link href={item.url}>
                          {item.icon}
                          <span>{item.title}</span>
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}

          {!isGuest && (
          <NavSecondary
            items={[
              {
                title: "Settings",
                url: "/settings",
                icon: <Settings2Icon />,
              },
            ]}
            className="mt-auto"
          />
          )}
        </SidebarContent>

        <SidebarFooter className="pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          {currentUser ? (
            <NavUser
              user={{
                name: currentUser.name,
                email: currentUser.email,
                avatar: currentUser.image ?? "",
              }}
            />
          ) : (
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton asChild tooltip="Sign in" className="h-11 md:h-9">
                  <Link href="/sign-in">
                    <LogInIcon />
                    <span>Sign in</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <SidebarMenuButton asChild tooltip="Create account" className="h-11 md:h-9">
                  <Link href="/sign-up">
                    <UserPlusIcon />
                    <span>Create account</span>
                  </Link>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          )}
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      {!isGuest && (
        <UploadDialog
          isOpen={isUploadOpen}
          onOpenChange={setIsUploadOpen}
          currentFolderPath={currentFolderPath}
        />
      )}
    </>
  );
}
