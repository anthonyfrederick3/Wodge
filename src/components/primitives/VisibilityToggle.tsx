import { TabBar } from "./TabBar";

/** Room/space visibility, as the create & settings forms model it. */
export type Visibility = "private" | "public";

/**
 * The Private | Public segmented toggle shared by every room/space create and
 * settings form. Just the control — each form supplies its own helper text below
 * it (the wording differs by context), so this stays purely presentational.
 *
 * Built ON `TabBar`, not beside it: the two were the same segmented control
 * drawn twice, and only one of them had the sliding pill — so Appearance in
 * settings animated between options while visibility snapped, in the same
 * dialog. One implementation means one behaviour, and the pill's measuring,
 * resize handling and no-fly-in-on-mount rules cannot drift apart from it.
 */
export function VisibilityToggle({
  value,
  onChange,
}: {
  value: Visibility;
  onChange: (visibility: Visibility) => void;
}) {
  return (
    <TabBar<Visibility>
      tabs={[
        { id: "private", label: "Private" },
        { id: "public", label: "Public" },
      ]}
      active={value}
      onSelect={onChange}
    />
  );
}
