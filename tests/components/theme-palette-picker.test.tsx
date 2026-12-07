import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { ThemePalettePicker } from "@/components/theme-palette-picker";
import { ThemeProvider } from "@/components/theme-provider";
import { THEME_PALETTES } from "@/lib/theme-palettes";
import { setup } from "../helpers/components-render";

const html = document.documentElement;

function renderPicker(defaultTheme = "light") {
  return setup(
    <ThemeProvider attribute="class" defaultTheme={defaultTheme} enableSystem disableTransitionOnChange>
      <ThemePalettePicker />
    </ThemeProvider>,
  );
}
const modes = () => screen.getByRole("radiogroup", { name: "Color mode" });
const group = (mode: "Light theme" | "Dark theme") => screen.getByRole("radiogroup", { name: mode });
const heading = (mode: "Light theme" | "Dark theme") => screen.getByRole("heading", { name: mode });

beforeEach(() => {
  localStorage.clear();
  html.className = "";
  html.removeAttribute("data-palette-light");
  html.removeAttribute("data-palette-dark");
  html.removeAttribute("style");
});
afterEach(() => {
  html.className = "";
  html.removeAttribute("data-palette-light");
  html.removeAttribute("data-palette-dark");
});

describe("<ThemePalettePicker>", () => {
  describe("color mode", () => {
    it("offers Light, Dark and System and marks the current mode once mounted", async () => {
      renderPicker();
      const radios = within(modes()).getAllByRole("radio");
      expect(radios.map((r) => r.textContent)).toEqual(["Light", "Dark", "System"]);
      await waitFor(() => expect(within(modes()).getByRole("radio", { name: "Light" })).toHaveAttribute("aria-checked", "true"));
      expect(within(modes()).getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "false");
    });

    it("switches to Dark: applies the class, persists it and marks the dark palette group active", async () => {
      const { user } = renderPicker();
      await waitFor(() => expect(within(heading("Light theme").parentElement!).getByText("Active")).toBeInTheDocument());

      await user.click(within(modes()).getByRole("radio", { name: "Dark" }));
      expect(within(modes()).getByRole("radio", { name: "Dark" })).toHaveAttribute("aria-checked", "true");
      await waitFor(() => expect(html).toHaveClass("dark"));
      expect(localStorage.getItem("theme")).toBe("dark");
      expect(within(heading("Dark theme").parentElement!).getByText("Active")).toBeInTheDocument();
      expect(within(heading("Light theme").parentElement!).queryByText("Active")).not.toBeInTheDocument();
    });

    it("System follows the device (light here) and keeps System selected", async () => {
      const { user } = renderPicker("dark");
      await user.click(within(modes()).getByRole("radio", { name: "System" }));
      expect(within(modes()).getByRole("radio", { name: "System" })).toHaveAttribute("aria-checked", "true");
      expect(localStorage.getItem("theme")).toBe("system");
      await waitFor(() => expect(html).not.toHaveClass("dark"));
      expect(within(heading("Light theme").parentElement!).getByText("Active")).toBeInTheDocument();
    });
  });

  describe("palettes", () => {
    it.each([
      ["Light theme", "light"],
      ["Dark theme", "dark"],
    ] as const)("%s lists every registered palette with its description, Classic selected by default", async (name, mode) => {
      renderPicker();
      const radios = within(group(name)).getAllByRole("radio");
      expect(radios.map((r) => r.textContent)).toEqual(THEME_PALETTES[mode].map((p) => p.label));
      expect(radios.map((r) => r.getAttribute("title"))).toEqual(THEME_PALETTES[mode].map((p) => p.description));
      await waitFor(() => expect(within(group(name)).getByRole("radio", { name: "Classic" })).toHaveAttribute("aria-checked", "true"));
    });

    it("applies and persists a palette for one mode without touching the other", async () => {
      const { user } = renderPicker();
      await user.click(within(group("Light theme")).getByRole("radio", { name: "Evergreen" }));

      expect(within(group("Light theme")).getByRole("radio", { name: "Evergreen" })).toHaveAttribute("aria-checked", "true");
      expect(within(group("Light theme")).getByRole("radio", { name: "Classic" })).toHaveAttribute("aria-checked", "false");
      expect(html).toHaveAttribute("data-palette-light", "evergreen");
      expect(localStorage.getItem("anticloud-palette-light")).toBe("evergreen");

      expect(within(group("Dark theme")).getByRole("radio", { name: "Classic" })).toHaveAttribute("aria-checked", "true");
      expect(html).not.toHaveAttribute("data-palette-dark");
      expect(localStorage.getItem("anticloud-palette-dark")).toBeNull();
    });

    it("choosing Classic removes the palette attribute but remembers the choice", async () => {
      html.setAttribute("data-palette-dark", "midnight");
      const { user } = renderPicker();
      await waitFor(() => expect(within(group("Dark theme")).getByRole("radio", { name: "Midnight" })).toHaveAttribute("aria-checked", "true"));
      await user.click(within(group("Dark theme")).getByRole("radio", { name: "Classic" }));
      expect(html).not.toHaveAttribute("data-palette-dark");
      expect(localStorage.getItem("anticloud-palette-dark")).toBe("default");
    });

    it("reads the palettes applied before hydration", async () => {
      html.setAttribute("data-palette-light", "sandstone");
      html.setAttribute("data-palette-dark", "iris");
      renderPicker();
      await waitFor(() => expect(within(group("Light theme")).getByRole("radio", { name: "Sandstone" })).toHaveAttribute("aria-checked", "true"));
      expect(within(group("Dark theme")).getByRole("radio", { name: "Iris" })).toHaveAttribute("aria-checked", "true");
    });

    it("ignores an unknown pre-hydration palette and shows Classic", async () => {
      html.setAttribute("data-palette-dark", "neon");
      renderPicker();
      await waitFor(() => expect(within(group("Dark theme")).getByRole("radio", { name: "Classic" })).toHaveAttribute("aria-checked", "true"));
    });

    it("renders a preview swatch per palette", () => {
      const { container } = renderPicker();
      const previews = [...container.querySelectorAll("[data-preview]")].map((el) => el.getAttribute("data-preview"));
      expect(previews).toEqual([
        ...THEME_PALETTES.light.map((p) => `light-${p.id}`),
        ...THEME_PALETTES.dark.map((p) => `dark-${p.id}`),
      ]);
    });
  });
});
