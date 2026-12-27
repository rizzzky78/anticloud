"use client";

import { useEffect, useState } from "react";
import { Check, ChevronsUpDown, Loader2, Lock, User, UsersRound, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { searchUsers } from "@/actions/users";
import { listGroups, type GroupSummary } from "@/actions/groups";
import { unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { cn } from "@/lib/utils";

export type DedicationRole = "VIEWER" | "EDITOR" | "ADMIN";

export interface DedicationValue {
  target: { type: "user" | "group"; id: string; name: string } | null;
  role: DedicationRole;
  isolated: boolean;
}

export const EMPTY_DEDICATION: DedicationValue = { target: null, role: "EDITOR", isolated: false };

/** Payload shape the folder actions accept. */
export function dedicationPayload(v: DedicationValue) {
  return {
    target: v.target ? { type: v.target.type, id: v.target.id } : null,
    role: v.role,
    isolated: v.isolated,
  };
}

const ROLE_HINT: Record<DedicationRole, string> = {
  VIEWER: "Can open and download files",
  EDITOR: "Can also upload, replace and create subfolders",
  ADMIN: "Can also rename, move, delete and share",
};

interface Hit {
  type: "user" | "group";
  id: string;
  name: string;
  detail: string | null;
}

/** Searchable person/group picker (people need 2+ characters). */
function TargetPicker({
  id,
  value,
  onChange,
  disabled,
}: {
  id: string;
  value: DedicationValue["target"];
  onChange: (t: DedicationValue["target"]) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [groups, setGroups] = useState<GroupSummary[] | null>(null);
  const [people, setPeople] = useState<Hit[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    if (!open || groups) return;
    listGroups()
      .then(unwrap)
      .then(setGroups)
      .catch(() => setGroups([]));
  }, [open, groups]);

  const searchesPeople = query.trim().length >= 2;
  if (useChanged(query)) {
    setSearching(searchesPeople);
    if (!searchesPeople) setPeople([]);
  }
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) return;
    let cancelled = false;
    const t = setTimeout(() => {
      searchUsers(q)
        .then(unwrap)
        .then((rows) => {
          if (cancelled) return;
          setPeople(
            rows.map((u) => ({
              type: "user" as const,
              id: u.id,
              name: u.name,
              detail: u.username ? `@${u.username}` : (u.email ?? null),
            })),
          );
        })
        .catch(() => !cancelled && setPeople([]))
        .finally(() => !cancelled && setSearching(false));
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [query]);

  const q = query.trim().toLowerCase();
  const groupHits = (groups ?? [])
    .filter((g) => !q || g.name.toLowerCase().includes(q))
    .slice(0, 20);

  return (
    <div className="flex gap-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className="min-w-0 flex-1 justify-between font-normal"
          >
            <span className={cn("flex min-w-0 items-center gap-2", !value && "text-muted-foreground")}>
              {value?.type === "group" ? (
                <UsersRound className="size-4 shrink-0" />
              ) : (
                <User className="size-4 shrink-0" />
              )}
              <span className="truncate">{value ? value.name : "Not dedicated — choose a person or group"}</span>
            </span>
            <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-(--radix-popover-trigger-width) min-w-72 p-0" align="start">
          <Command shouldFilter={false}>
            <CommandInput
              placeholder="Search people or groups…"
              value={query}
              onValueChange={setQuery}
            />
            <CommandList>
              <CommandEmpty>
                {searching ? (
                  <span className="inline-flex items-center gap-2">
                    <Loader2 className="size-4 animate-spin" /> Searching…
                  </span>
                ) : q.length < 2 ? (
                  "Type at least 2 characters to find people."
                ) : (
                  "No matches."
                )}
              </CommandEmpty>
              {people.length > 0 && (
                <CommandGroup heading="People">
                  {people.map((h) => (
                    <CommandItem
                      key={`u-${h.id}`}
                      value={`u-${h.id}`}
                      onSelect={() => {
                        onChange({ type: "user", id: h.id, name: h.name });
                        setOpen(false);
                      }}
                    >
                      <User className="size-4" />
                      <span className="truncate">{h.name}</span>
                      {h.detail && <span className="ml-auto truncate text-xs text-muted-foreground">{h.detail}</span>}
                      {value?.type === "user" && value.id === h.id && <Check className="size-4" />}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
              {groupHits.length > 0 && (
                <CommandGroup heading="Groups">
                  {groupHits.map((g) => (
                    <CommandItem
                      key={`g-${g.id}`}
                      value={`g-${g.id}`}
                      onSelect={() => {
                        onChange({ type: "group", id: g.id, name: g.name });
                        setOpen(false);
                      }}
                    >
                      <UsersRound className="size-4" />
                      <span className="truncate">{g.name}</span>
                      <span className="ml-auto text-xs text-muted-foreground">
                        {g.memberCount} member{g.memberCount === 1 ? "" : "s"}
                      </span>
                      {value?.type === "group" && value.id === g.id && <Check className="size-4" />}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {value && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          onClick={() => onChange(null)}
          aria-label="Remove dedication"
        >
          <X />
        </Button>
      )}
    </div>
  );
}

/**
 * Dedicated-folder settings: assign the folder to one person or group with an
 * access level, and optionally isolate it from everyone else.
 */
export function FolderDedicationFields({
  value,
  onChange,
  disabled,
}: {
  value: DedicationValue;
  onChange: (v: DedicationValue) => void;
  disabled?: boolean;
}) {
  return (
    <div className="space-y-4 rounded-lg border bg-muted/30 p-3 sm:p-4">
      <div className="space-y-1.5">
        {/* A combobox takes no name from its content: label it explicitly. */}
        <Label htmlFor="dedication-target">Dedicated to</Label>
        <TargetPicker
          id="dedication-target"
          value={value.target}
          onChange={(target) => onChange({ ...value, target })}
          disabled={disabled}
        />
      </div>

      {value.target && (
        <div className="space-y-1.5">
          <Label htmlFor="dedication-role">Their access</Label>
          <Select
            value={value.role}
            onValueChange={(role) => onChange({ ...value, role: role as DedicationRole })}
            disabled={disabled}
          >
            <SelectTrigger id="dedication-role" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="VIEWER">Viewer</SelectItem>
              <SelectItem value="EDITOR">Editor</SelectItem>
              <SelectItem value="ADMIN">Manager</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{ROLE_HINT[value.role]}. Only the folder owner and superadmins can change these settings.</p>
        </div>
      )}

      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5">
          <Label htmlFor="dedication-isolated" className="flex items-center gap-1.5">
            <Lock className="size-3.5" /> Isolate this folder
          </Label>
          <p className="text-xs text-muted-foreground">
            Only you, {value.target ? value.target.name : "the dedicated person or group"}, people this folder
            is shared with and superadmins can see anything inside — even files marked public.
          </p>
        </div>
        <Switch
          id="dedication-isolated"
          checked={value.isolated}
          onCheckedChange={(isolated) => onChange({ ...value, isolated })}
          disabled={disabled}
        />
      </div>
    </div>
  );
}
