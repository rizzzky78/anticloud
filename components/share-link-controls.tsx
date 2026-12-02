"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type LinkKind = "FILE" | "FOLDER" | "REQUEST";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const EXPIRY_PRESETS = [
  { value: "1h", label: "1 hour", ms: HOUR },
  { value: "1d", label: "1 day", ms: DAY },
  { value: "7d", label: "7 days", ms: 7 * DAY },
  { value: "30d", label: "30 days", ms: 30 * DAY },
  { value: "90d", label: "90 days", ms: 90 * DAY },
  { value: "never", label: "Never", ms: null },
] as const;

/** Form state of a link's controls (all strings, as typed). */
export interface LinkControlsState {
  label: string;
  /** An EXPIRY_PRESETS value, or "keep" when editing. */
  expiry: string;
  password: string;
  /** Editing only: remove the current password. */
  clearPassword: boolean;
  maxViews: string;
  maxDownloads: string;
  allowDownload: boolean;
  maxUploads: string;
  maxUploadMb: string;
  allowedTypes: string;
}

export function emptyControls(kind: LinkKind): LinkControlsState {
  return {
    label: "",
    expiry: kind === "REQUEST" ? "30d" : "7d",
    password: "",
    clearPassword: false,
    maxViews: "",
    maxDownloads: "",
    allowDownload: true,
    maxUploads: "",
    maxUploadMb: "",
    allowedTypes: "",
  };
}

function parseLimit(value: string, field: string, max = 100_000): number | null {
  const v = value.trim();
  if (!v) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new Error(`${field} must be a whole number between 1 and ${max.toLocaleString()}`);
  }
  return n;
}

/**
 * Turn form state into an action payload. Throws a user-facing Error on bad
 * input; the server validates everything again. `editing` omits unchanged
 * expiry ("keep") and password (empty, unless cleared).
 */
export function controlsToPayload(
  state: LinkControlsState,
  kind: LinkKind,
  editing = false,
): Record<string, unknown> {
  const out: Record<string, unknown> = { label: state.label.trim().slice(0, 80) };

  if (state.expiry !== "keep") {
    const preset = EXPIRY_PRESETS.find((p) => p.value === state.expiry);
    out.expiresAt = preset?.ms ? new Date(Date.now() + preset.ms).toISOString() : null;
  }

  if (state.password) {
    if (state.password.length < 4) throw new Error("Password must be at least 4 characters");
    out.password = state.password;
  } else if (!editing || state.clearPassword) {
    out.password = "";
  }

  if (kind === "REQUEST") {
    out.maxUploads = parseLimit(state.maxUploads, "Upload limit");
    out.maxUploadMb = parseLimit(state.maxUploadMb, "Max file size", 2048);
    out.allowedExtensions = state.allowedTypes
      .split(/[\s,;]+/)
      .map((t) => t.trim().toLowerCase().replace(/^\.+/, ""))
      .filter(Boolean);
    if ((out.allowedExtensions as string[]).some((e) => !/^[a-z0-9]{1,10}$/.test(e))) {
      throw new Error("File types must be extensions like pdf, jpg or docx");
    }
  } else {
    out.maxViews = parseLimit(state.maxViews, "Open limit");
    out.maxDownloads = parseLimit(state.maxDownloads, "Download limit");
    out.allowDownload = state.allowDownload;
  }
  return out;
}

interface LinkControlsFieldsProps {
  kind: LinkKind;
  state: LinkControlsState;
  onChange: (next: LinkControlsState) => void;
  disabled?: boolean;
  /** Editing an existing link: adds "keep current" choices. */
  editing?: { hasPassword: boolean } | null;
  /** Hide the label field (email shares label links by recipient). */
  hideLabel?: boolean;
  /** Hide the open limit (the email panel sets it per recipient). */
  hideViewLimit?: boolean;
  idPrefix: string;
}

/** Expiry, password, caps and view-only (or upload limits) for a share link. */
export function LinkControlsFields({
  kind,
  state,
  onChange,
  disabled,
  editing = null,
  hideLabel = false,
  hideViewLimit = false,
  idPrefix,
}: LinkControlsFieldsProps) {
  const set = <K extends keyof LinkControlsState>(key: K, value: LinkControlsState[K]) =>
    onChange({ ...state, [key]: value });
  const id = (name: string) => `${idPrefix}-${name}`;

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {!hideLabel && (
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor={id("label")} className="text-xs">
            {kind === "REQUEST" ? "What are you asking for? (optional)" : "Label (optional)"}
          </Label>
          <Input
            id={id("label")}
            value={state.label}
            maxLength={80}
            onChange={(e) => set("label", e.target.value)}
            placeholder={kind === "REQUEST" ? "e.g. Signed contracts for Q3" : "e.g. Vendor review"}
            disabled={disabled}
          />
        </div>
      )}
      <div className="space-y-1.5">
        <Label className="text-xs">{kind === "REQUEST" ? "Accept uploads for" : "Expires after"}</Label>
        <Select value={state.expiry} onValueChange={(v) => set("expiry", v)} disabled={disabled}>
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {editing && <SelectItem value="keep">Keep current expiry</SelectItem>}
            {EXPIRY_PRESETS.map((o) => (
              <SelectItem key={o.value} value={o.value}>
                {o.ms ? `${o.label} from now` : "Never expires"}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={id("password")} className="text-xs">
          {editing?.hasPassword ? "New password (optional)" : "Password (optional)"}
        </Label>
        <Input
          id={id("password")}
          type="password"
          autoComplete="new-password"
          maxLength={128}
          value={state.password}
          onChange={(e) => onChange({ ...state, password: e.target.value, clearPassword: false })}
          placeholder={editing?.hasPassword ? "Leave empty to keep" : "At least 4 characters"}
          disabled={disabled || state.clearPassword}
        />
        {editing?.hasPassword && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch
              checked={state.clearPassword}
              onCheckedChange={(v) => onChange({ ...state, clearPassword: v, password: "" })}
              disabled={disabled}
            />
            Remove password
          </label>
        )}
      </div>

      {kind === "REQUEST" ? (
        <>
          <div className="space-y-1.5">
            <Label htmlFor={id("max-uploads")} className="text-xs">Upload limit</Label>
            <Input
              id={id("max-uploads")}
              type="number"
              inputMode="numeric"
              min={1}
              value={state.maxUploads}
              onChange={(e) => set("maxUploads", e.target.value)}
              placeholder="Unlimited"
              disabled={disabled}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={id("max-size")} className="text-xs">Max file size (MB)</Label>
            <Input
              id={id("max-size")}
              type="number"
              inputMode="numeric"
              min={1}
              max={2048}
              value={state.maxUploadMb}
              onChange={(e) => set("maxUploadMb", e.target.value)}
              placeholder="2048"
              disabled={disabled}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor={id("types")} className="text-xs">Allowed file types (optional)</Label>
            <Input
              id={id("types")}
              value={state.allowedTypes}
              maxLength={300}
              onChange={(e) => set("allowedTypes", e.target.value)}
              placeholder="e.g. pdf, docx, jpg — empty allows any type"
              disabled={disabled}
            />
          </div>
        </>
      ) : (
        <>
          {!hideViewLimit && (
            <div className="space-y-1.5">
              <Label htmlFor={id("max-views")} className="text-xs">Open limit</Label>
              <Input
                id={id("max-views")}
                type="number"
                inputMode="numeric"
                min={1}
                value={state.maxViews}
                onChange={(e) => set("maxViews", e.target.value)}
                placeholder="Unlimited"
                disabled={disabled}
              />
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor={id("max-downloads")} className="text-xs">Download limit</Label>
            <Input
              id={id("max-downloads")}
              type="number"
              inputMode="numeric"
              min={1}
              value={state.maxDownloads}
              onChange={(e) => set("maxDownloads", e.target.value)}
              placeholder="Unlimited"
              disabled={disabled || !state.allowDownload}
            />
          </div>
          <label className="flex items-start gap-3 rounded-lg border p-3 sm:col-span-2">
            <Switch
              checked={state.allowDownload}
              onCheckedChange={(v) => set("allowDownload", v)}
              disabled={disabled}
              className="mt-0.5"
            />
            <span className="space-y-0.5">
              <span className="block text-sm font-medium">Allow downloads</span>
              <span className="block text-xs text-muted-foreground">
                Off = view only. Previews still work, so anything a browser can show can be
                saved by a determined viewer.
              </span>
            </span>
          </label>
        </>
      )}
    </div>
  );
}
