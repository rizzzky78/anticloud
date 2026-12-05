"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useSearchParams, useRouter } from "next/navigation";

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
  Settings2Icon,
  CloudIcon,
  UploadIcon,
  FileBraces,
  Share2Icon,
  UsersRoundIcon,
  StarIcon,
  ClockIcon,
  HardDriveIcon,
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
  { title: "Audit", url: "/admin/audit", icon: <FileBraces /> },
];

export function AppSidebar({
  user,
  ...props
}: React.ComponentProps<typeof Sidebar> & { user: AppSidebarUser }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const [isUploadOpen, setIsUploadOpen] = React.useState(false);
  const { isMobile, setOpenMobile } = useSidebar();

  // The mobile sidebar is an off-canvas sheet: close it once a link navigates.
  React.useEffect(() => {
    setOpenMobile(false);
  }, [pathname, searchParams, setOpenMobile]);

  const currentUser = user;

  const isAdmin =
    currentUser.role === "ADMIN" || currentUser.role === "SUPERADMIN";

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
  ];

  return (
    <>
      <Sidebar collapsible="icon" {...props}>
        <SidebarHeader className="gap-4 pt-[max(0.5rem,env(safe-area-inset-top))] dark:bg-zinc-900">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                asChild
                tooltip="Anticloud"
                className="data-[slot=sidebar-menu-button]:p-1.5!"
              >
                <Link href="/files">
                  <CloudIcon className="size-5!" />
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
                onClick={() => {
                  if (isMobile) setOpenMobile(false);
                  setIsUploadOpen(true);
                }}
                className="h-12 cursor-pointer justify-center gap-2.5 rounded-full border border-zinc-200/80 bg-white px-5 text-sm font-semibold text-zinc-800 shadow-sm hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 group-data-[collapsible=icon]:rounded-lg"
              >
                <UploadIcon className="size-4.5" />
                <span>Upload File</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarHeader>

        <SidebarContent className="dark:bg-zinc-900">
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
        </SidebarContent>

        <SidebarFooter className="pb-[max(0.5rem,env(safe-area-inset-bottom))] dark:bg-zinc-900">
          <NavUser
            user={{
              name: currentUser.name,
              email: currentUser.email,
              avatar: currentUser.image ?? "",
            }}
          />
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <UploadDialog
        isOpen={isUploadOpen}
        onOpenChange={setIsUploadOpen}
        currentFolderPath={currentFolderPath}
        onSuccess={() => {
          router.refresh();
        }}
      />
    </>
  );
}
