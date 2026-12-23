"use client";

import { useId, useState } from "react";
import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";

interface NumberInputProps {
  id?: string;
  label?: string;
  value: number | null;
  min: number;
  max: number;
  placeholder?: string;
  className?: string;
  /** `null` when the box is emptied; without `placeholder` an empty box restores the last value. */
  onChange: (value: number | null) => void;
}

/** A number box that may be mid-edit: the value is clamped and reported when it is left or Enter is pressed. */
export function NumberInput({ id, label, value, min, max, placeholder, className, onChange }: NumberInputProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    setDraft(null);
    if (draft.trim() === "") {
      if (placeholder) onChange(null);
      return;
    }
    const number = Number(draft);
    if (Number.isFinite(number)) onChange(Math.min(max, Math.max(min, Math.round(number))));
  };
  return (
    <Input
      id={id}
      aria-label={label}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      placeholder={placeholder}
      className={className}
      value={draft ?? value ?? ""}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => event.key === "Enter" && commit()}
    />
  );
}

interface SliderFieldProps {
  label: string;
  description?: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}

/** A slider with a number box: quick by pointer, exact by keyboard. */
export function SliderField({ label, description, value, min, max, onChange }: SliderFieldProps) {
  const id = useId();
  return (
    <Field>
      <div className="flex items-center justify-between gap-3">
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <NumberInput
          id={id}
          value={value}
          min={min}
          max={max}
          className="h-8 w-20 text-right tabular-nums"
          onChange={(next) => next !== null && onChange(next)}
        />
      </div>
      <Slider aria-label={label} value={[value]} min={min} max={max} onValueChange={([next]) => onChange(next)} />
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

interface SelectFieldProps<T extends string> {
  label: string;
  description?: string;
  value: T;
  options: readonly (readonly [value: T, label: string])[];
  onChange: (value: T) => void;
}

export function SelectField<T extends string>({ label, description, value, options, onChange }: SelectFieldProps<T>) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <NativeSelect id={id} className="w-full" value={value} onChange={(event) => onChange(event.target.value as T)}>
        {options.map(([option, text]) => (
          <NativeSelectOption key={option} value={option}>
            {text}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  );
}

interface SwitchFieldProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export function SwitchField({ label, description, checked, onChange }: SwitchFieldProps) {
  const id = useId();
  return (
    <Field orientation="horizontal">
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        {description && <FieldDescription>{description}</FieldDescription>}
      </FieldContent>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </Field>
  );
}

export function ColorField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const id = useId();
  return (
    <Field orientation="horizontal">
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type="color"
        className="h-9 w-16 cursor-pointer p-1"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
}
