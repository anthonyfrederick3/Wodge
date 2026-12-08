import { useState } from "react";
import { useCreateDm } from "../../hooks/rooms/useCreateDm";
import { Button } from "../primitives/Button";
import { InlineError } from "../primitives/InlineError";
import { Input } from "../primitives/Input";

/**
 * Start a direct message with a user id. On success it clears the field and
 * hands the new room id to `onCreated` (the App navigates to it). Failures
 * (invalid user, server error) surface inline.
 */
export function NewDmForm({ onCreated }: { onCreated: (roomId: string) => void }) {
  const [value, setValue] = useState("");
  const createDm = useCreateDm();
  const trimmed = value.trim();

  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        if (!trimmed || createDm.isPending) return;
        createDm.mutate(
          { userId: trimmed },
          {
            onSuccess: (room) => {
              setValue("");
              onCreated(room.id);
            },
          },
        );
      }}
    >
      <div className="flex min-w-0 gap-2">
        <Input
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
          }}
          placeholder="bob or @user:server"
          aria-label="User id to message"
          invalid={createDm.isError}
          // min-w-0 lets the input shrink in this flex row (avoids the input's
          // intrinsic min-width forcing the rail to overflow horizontally).
          className="min-w-0 flex-1"
        />
        <Button type="submit" disabled={!trimmed || createDm.isPending} className="shrink-0">
          {createDm.isPending ? "Starting…" : "Message"}
        </Button>
      </div>
      {createDm.isError && <InlineError>Couldn't start DM: {createDm.error.message}</InlineError>}
    </form>
  );
}
