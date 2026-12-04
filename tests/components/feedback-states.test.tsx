import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { Star } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { ErrorFallback } from "@/components/error-fallback";
import { ErrorState } from "@/components/error-state";
import { LoadingRows } from "@/components/loading-rows";
import { NotFoundState } from "@/components/not-found-state";
import { RelativeDate } from "@/components/relative-date";
import { formatDate, formatRelativeDate } from "@/lib/format";
import { setup } from "../helpers/components-render";

afterEach(() => vi.unstubAllEnvs());

describe("<EmptyState>", () => {
  it("renders the title, description, custom icon and actions", () => {
    render(
      <EmptyState icon={<Star data-testid="star" />} title="No starred files" description="Star a file to pin it here.">
        <button>Browse files</button>
      </EmptyState>,
    );
    expect(screen.getByText("No starred files")).toBeInTheDocument();
    expect(screen.getByText("Star a file to pin it here.")).toBeInTheDocument();
    expect(screen.getByTestId("star")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browse files" })).toBeInTheDocument();
  });

  it("falls back to the inbox icon and omits optional parts", () => {
    const { container } = render(<EmptyState title="Nothing here" />);
    expect(screen.getByText("Nothing here")).toBeInTheDocument();
    expect(container.querySelector("svg.lucide-inbox")).not.toBeNull();
    expect(container.querySelector('[data-slot="empty-description"]')).toBeNull();
    expect(container.querySelector('[data-slot="empty-content"]')).toBeNull();
  });
});

describe("<ErrorState>", () => {
  it("is an alert with default copy", () => {
    render(<ErrorState />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong");
    expect(alert).toHaveTextContent("An unexpected error occurred. Please try again.");
  });

  it("accepts a custom title and message", () => {
    render(<ErrorState title="Could not load groups" message="Check your connection." />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load groupsCheck your connection.");
  });
});

describe("<NotFoundState>", () => {
  it("explains the 404 and links back to files", () => {
    render(<NotFoundState className="py-20" />);
    expect(screen.getByText("Page not found")).toBeInTheDocument();
    expect(screen.getByText(/does not exist, was moved, or you no longer have access/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to your files" })).toHaveAttribute("href", "/files");
  });
});

describe("<LoadingRows>", () => {
  it("renders five skeleton rows by default", () => {
    const { container } = render(<LoadingRows />);
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(5);
  });

  it("renders the requested number of rows", () => {
    const { container } = render(<LoadingRows rows={2} className="mt-4" />);
    expect(container.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(2);
    expect(container.firstElementChild).toHaveClass("mt-4");
  });
});

describe("<RelativeDate>", () => {
  it("shows the relative time after mount with the absolute date as a tooltip", () => {
    const iso = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    render(<RelativeDate iso={iso} className="text-xs" />);
    const span = screen.getByTitle(formatDate(iso));
    expect(span).toHaveTextContent(formatRelativeDate(iso));
    expect(span).toHaveTextContent("3 days ago");
    expect(span).toHaveClass("text-xs");
  });
});

describe("<ErrorFallback>", () => {
  const error = Object.assign(new Error("db connection refused at 10.0.0.5"), { digest: "123456789" });

  it("shows default copy, home link, reference code and logs the error", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ErrorFallback error={error} />);
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go home" })).toHaveAttribute("href", "/");
    expect(screen.getByText("123456789")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(log).toHaveBeenCalledWith(error);
  });

  it("never shows the error message outside development", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "production");
    render(<ErrorFallback error={error} />);
    expect(screen.queryByText(/db connection refused/)).not.toBeInTheDocument();
  });

  it("shows the message in development to aid debugging", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    render(<ErrorFallback error={error} />);
    expect(screen.getByText("db connection refused at 10.0.0.5")).toBeInTheDocument();
  });

  it("retries, hides home, and omits the reference without a digest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onRetry = vi.fn();
    const { user } = setup(
      <ErrorFallback error={new Error("x")} onRetry={onRetry} showHome={false} title="Could not load file" description="Try again later." />,
    );
    expect(screen.getByText("Could not load file")).toBeInTheDocument();
    expect(screen.getByText("Try again later.")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Go home" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Reference code/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("logs again when the error changes", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(<ErrorFallback error={error} />);
    const next = new Error("second");
    act(() => rerender(<ErrorFallback error={next} />));
    expect(log).toHaveBeenLastCalledWith(next);
  });
});
