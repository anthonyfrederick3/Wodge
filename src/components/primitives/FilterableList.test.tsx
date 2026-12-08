import { describe, it, expect } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { FilterableList } from "./FilterableList";

interface Row {
  id: string;
  name: string;
}

function renderList(props: Partial<Parameters<typeof FilterableList<Row>>[0]> = {}) {
  const items: Row[] = props.items ?? [
    { id: "a", name: "Alpha" },
    { id: "b", name: "Bravo" },
  ];
  return render(
    <FilterableList<Row>
      items={items}
      isLoading={props.isLoading ?? false}
      isError={props.isError ?? false}
      matches={(item, needle) => item.name.toLowerCase().includes(needle)}
      getKey={(item) => item.id}
      renderRow={(item) => <span>{item.name}</span>}
      filterLabel="Filter rows"
      filterPlaceholder="Filter…"
      loadingLabel="Loading…"
      errorLabel="Couldn’t load"
      emptyLabel="Nothing here."
      noMatchLabel="No match."
      {...props}
    />,
  );
}

describe("FilterableList", () => {
  it("renders items as bordered card rows", () => {
    renderList();
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.className).toContain("border");
    expect(screen.getByText("Alpha")).toBeInTheDocument();
  });

  it("filters via the search box using the matches predicate", async () => {
    const user = userEvent.setup();
    renderList();
    await user.type(screen.getByLabelText("Filter rows"), "brav");
    await waitFor(() => {
      expect(screen.queryByText("Alpha")).toBeNull();
    });
    expect(screen.getByText("Bravo")).toBeInTheDocument();
  });

  it("shows the empty label with no items, and the no-match label when a filter excludes all", async () => {
    const user = userEvent.setup();
    const { rerender } = renderList({ items: [] });
    expect(screen.getByText("Nothing here.")).toBeInTheDocument();

    rerender(
      <FilterableList<Row>
        items={[{ id: "a", name: "Alpha" }]}
        isLoading={false}
        isError={false}
        matches={(item, needle) => item.name.toLowerCase().includes(needle)}
        getKey={(item) => item.id}
        renderRow={(item) => <span>{item.name}</span>}
        filterLabel="Filter rows"
        filterPlaceholder="Filter…"
        loadingLabel="Loading…"
        errorLabel="Couldn’t load"
        emptyLabel="Nothing here."
        noMatchLabel="No match."
      />,
    );
    await user.type(screen.getByLabelText("Filter rows"), "zzz");
    expect(await screen.findByText("No match.")).toBeInTheDocument();
  });

  it("surfaces loading and error states", () => {
    const { rerender } = renderList({ isLoading: true });
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    rerender(
      <FilterableList<Row>
        items={[]}
        isLoading={false}
        isError
        errorMessage="boom"
        matches={() => true}
        getKey={(item) => item.id}
        renderRow={() => null}
        filterLabel="Filter rows"
        filterPlaceholder="Filter…"
        loadingLabel="Loading…"
        errorLabel="Couldn’t load"
        emptyLabel="Nothing here."
        noMatchLabel="No match."
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t load: boom");
  });

  it("renders the header block above the filter", () => {
    renderList({ header: <p>A description</p> });
    expect(screen.getByText("A description")).toBeInTheDocument();
  });
});
