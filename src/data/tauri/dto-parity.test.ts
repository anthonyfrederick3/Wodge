import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

/**
 * DTO drift guard (audit-3 A4). The native (Tauri) Rust layer returns serde structs
 * (src-tauri/src/dto.rs) that must serialize to the SAME shape the TS contract
 * (packages/contracts/src/dtos/*) defines — the frontend deserializes them as those types.
 *
 * Direction matters: TS is the source of truth (the web layer is primary), so this is
 * NOT ts-rs codegen (which would make Rust the source). Instead this parses both sides
 * and asserts, per DTO:
 *   - every Rust field is a real TS field (no rogue/renamed/mis-cased field reaches the
 *     frontend), and
 *   - the Rust struct covers every REQUIRED TS field (a partial foundation may omit
 *     OPTIONAL fields — e.g. avatar URLs — but not required ones).
 * So either side drifting breaks this test. The tagged EncryptionDTO union is covered
 * by its own serialization test in dto.rs.
 */

// vitest runs from the repo root, so resolve contract files from cwd.
function repoFile(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}

/** All + required field names of a TS interface (syntactic parse; `?` ⇒ optional). */
function tsInterfaceFields(
  source: string,
  name: string,
): { all: Set<string>; required: Set<string> } {
  const sf = ts.createSourceFile(`${name}.ts`, source, ts.ScriptTarget.Latest, true);
  const all = new Set<string>();
  const required = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === name) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) && ts.isIdentifier(member.name)) {
          all.add(member.name.text);
          if (member.questionToken === undefined) required.add(member.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (all.size === 0) throw new Error(`TS interface ${name} not found or has no fields`);
  return { all, required };
}

function snakeToCamel(field: string): string {
  return field.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

/**
 * Serde field names of a `#[serde(rename_all = "camelCase")]` Rust struct. Focused on
 * the flat DTO structs in dto.rs (no nested braces in a body); throws if the struct or
 * a field-level `#[serde(rename)]` (which this doesn't resolve) would make it unsafe.
 */
function rustStructFields(source: string, name: string): string[] {
  const match = new RegExp(`struct ${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(source);
  if (!match) throw new Error(`Rust struct ${name} not found in dto.rs`);
  // A capture group is optional in the type even when the pattern guarantees
  // it; a missing body means the regex changed and must fail loudly.
  const body = match[1];
  if (body === undefined) throw new Error(`Rust struct ${name} matched but captured no body`);
  if (/#\[serde\(rename\b/.test(body)) {
    throw new Error(`${name} uses a field-level #[serde(rename)] this parser doesn't resolve`);
  }
  const fields: string[] = [];
  for (const line of body.split("\n")) {
    const fieldMatch = /^\s*pub\s+([a-z_][a-z0-9_]*)\s*:/i.exec(line);
    const captured = fieldMatch?.[1];
    if (captured !== undefined) fields.push(snakeToCamel(captured));
  }
  if (fields.length === 0) throw new Error(`Rust struct ${name} has no parsed fields`);
  return fields;
}

const rustSource = repoFile("src-tauri/src/dto.rs");
const authSource = repoFile("packages/contracts/src/dtos/auth.ts");
const roomsSource = repoFile("packages/contracts/src/dtos/rooms.ts");
const spacesSource = repoFile("packages/contracts/src/dtos/spaces.ts");
const timelineSource = repoFile("packages/contracts/src/dtos/timeline.ts");
const adminSource = repoFile("packages/contracts/src/dtos/admin.ts");
const searchSource = repoFile("packages/contracts/src/dtos/search.ts");
const typingSource = repoFile("packages/contracts/src/dtos/typing.ts");

const CASES = [
  { rust: "SessionDto", tsName: "SessionDTO", tsSource: authSource },
  { rust: "ServerInfoDto", tsName: "ServerInfoDTO", tsSource: authSource },
  { rust: "SsoProviderDto", tsName: "SsoProviderDTO", tsSource: authSource },
  { rust: "SsoFlowDto", tsName: "SsoFlowDTO", tsSource: authSource },
  { rust: "EncryptionBootstrapDto", tsName: "EncryptionBootstrapDTO", tsSource: authSource },
  { rust: "EncryptionStateDto", tsName: "EncryptionStateDTO", tsSource: authSource },
  { rust: "OwnDeviceDto", tsName: "OwnDeviceDTO", tsSource: authSource },
  { rust: "UnreadDto", tsName: "UnreadDTO", tsSource: roomsSource },
  { rust: "TypingDto", tsName: "TypingDTO", tsSource: typingSource },
  { rust: "RoomDto", tsName: "RoomDTO", tsSource: roomsSource },
  { rust: "RoomInviteDto", tsName: "RoomInviteDTO", tsSource: roomsSource },
  { rust: "PublicRoomDto", tsName: "PublicRoomDTO", tsSource: roomsSource },
  { rust: "SpaceDto", tsName: "SpaceDTO", tsSource: spacesSource },
  { rust: "SpaceChildRefDto", tsName: "SpaceChildRefDTO", tsSource: spacesSource },
  { rust: "SpaceTreeDto", tsName: "SpaceTreeDTO", tsSource: spacesSource },
  { rust: "SpaceRoomDto", tsName: "SpaceRoomDTO", tsSource: spacesSource },
  { rust: "EventDto", tsName: "EventDTO", tsSource: timelineSource },
  { rust: "ReactionDto", tsName: "ReactionDTO", tsSource: timelineSource },
  { rust: "TimelineDto", tsName: "TimelineDTO", tsSource: timelineSource },
  { rust: "EditStateDto", tsName: "EditStateDTO", tsSource: timelineSource },
  { rust: "PowerLevelsDto", tsName: "PowerLevelsDTO", tsSource: adminSource },
  { rust: "MemberDto", tsName: "MemberDTO", tsSource: adminSource },
  { rust: "AdminUserDto", tsName: "AdminUserDTO", tsSource: adminSource },
  { rust: "AdminRoomDto", tsName: "AdminRoomDTO", tsSource: adminSource },
  { rust: "SearchHitDto", tsName: "SearchHitDTO", tsSource: searchSource },
  { rust: "BoardEventContentDto", tsName: "BoardEventContentDTO", tsSource: roomsSource },
  { rust: "BoardStateEventDto", tsName: "BoardStateEventDTO", tsSource: roomsSource },
  {
    rust: "BoardThumbnailContentDto",
    tsName: "BoardThumbnailContentDTO",
    tsSource: roomsSource,
  },
  { rust: "BoardThumbnailEventDto", tsName: "BoardThumbnailEventDTO", tsSource: roomsSource },
] as const;

describe("Tauri Rust DTO ⟷ TS contract parity", () => {
  for (const { rust, tsName, tsSource } of CASES) {
    it(`${rust} matches ${tsName}: no rogue fields, covers all required`, () => {
      const { all, required } = tsInterfaceFields(tsSource, tsName);
      const rustFields = rustStructFields(rustSource, rust);
      const rustSet = new Set(rustFields);

      const rogue = rustFields.filter((f) => !all.has(f));
      expect(rogue, `${rust} emits field(s) absent from ${tsName}: ${rogue.join(", ")}`).toEqual(
        [],
      );

      const missingRequired = [...required].filter((f) => !rustSet.has(f));
      expect(
        missingRequired,
        `${rust} is missing REQUIRED ${tsName} field(s): ${missingRequired.join(", ")}`,
      ).toEqual([]);
    });
  }
});
