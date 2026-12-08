/**
 * The default-deny policy table.
 *
 * This is the security boundary. Mediation is only "one chokepoint" if the
 * gateway is NOT a generic forwarder: a proxy that passed arbitrary Penpot
 * methods through would inherit every weakness of a ~154-method API, several of
 * which are known to leak across files (a view-only bundle that returns the team
 * roster with cleartext emails, an export that honours a client-supplied
 * "include libraries" flag, an existence oracle that needs no auth at all).
 * None of those is reachable here, because none of them is in this table.
 *
 * Every entry is reviewed, and every entry answers three questions:
 *   1. what capability does the caller need?
 *   2. which file(s) does this call touch — including ones named only indirectly?
 *   3. can the response name a file other than the one in scope?
 *
 * The set of methods is drawn from what the embedded editor actually issues on
 * open-and-edit, not from what Penpot offers. Anything absent is denied, which is
 * the point: a Penpot upgrade that starts requiring a new call fails loudly in
 * the capture test rather than silently widening the boundary.
 */

/** Capabilities as the ACL bridge names them. */
export type Capability = "view" | "comment" | "edit" | "export" | "inspect";

/**
 * Where the file ids a call touches are found.
 *
 * `query` and `body` cover the direct target. `indirect` marks a call that
 * dereferences a resource id whose owning file only the SERVER knows — media
 * clone sources, upload sessions, bare sub-object ids. Those cannot be resolved
 * from the request alone, so an entry that needs one must declare it and the
 * pipeline must resolve it before authorising.
 */
export interface ScopeExtractor {
  /** Query-string parameters carrying a file id. */
  readonly queryFileParams?: readonly string[];
  /** Body fields carrying a file id (transit body, parsed only for these keys). */
  readonly bodyFileParams?: readonly string[];
  /**
   * Body fields carrying a resource id whose owning file needs a server-side
   * lookup. Declaring one obliges the pipeline to resolve and check it.
   */
  readonly indirectResourceParams?: readonly string[];
}

export interface PolicyEntry {
  readonly method: string;
  readonly capability: Capability;
  readonly scope: ScopeExtractor;
  /**
   * What this entry's scope is measured against. Defaults to `"file"` — every
   * touched file must be the ticket's root, the boundary the file reads live by.
   *
   * `"team"` scopes to the ticket's ONE team instead: the admitted file's team,
   * bound into the ticket at mint. `"self"` names nothing — the call returns
   * whatever the injected credential owns (this user's own profile), so it is
   * safe with authentication alone. Both exist for the editor's boot, which needs
   * the caller's profile and the file's team before it can render anything, and
   * neither of which is a file.
   */
  readonly scopeKind?: "file" | "team" | "self";
  /**
   * For a `"team"`-scoped entry: where the team id is carried, checked to equal
   * the ticket's team. Same body-over-query rule as file params.
   */
  readonly teamParams?: {
    readonly queryParams?: readonly string[];
    readonly bodyParams?: readonly string[];
  };
  /**
   * Whether this method's own grade must be derived fresh rather than taken from
   * the ACL cache. Anything that persists a change does; a read may not.
   *
   * Stated per entry rather than inferred from the method's name. A naming rule
   * (`get-*` is a read) happens to fit today's table and would silently
   * misclassify the first method that broke the convention.
   */
  readonly freshGrade: boolean;
}

/**
 * `update-file` and the thumbnail writes duplicate their file id into the QUERY
 * STRING as well as the transit body. That is what lets the gateway scope the
 * single most important mutation without parsing a document payload — a property
 * worth preserving deliberately rather than relying on by accident.
 */
export const POLICY: readonly PolicyEntry[] = [
  // --- File reads: the open path ---
  {
    method: "get-file",
    capability: "view",
    scope: { queryFileParams: ["id"], bodyFileParams: ["id"] },
    freshGrade: false,
  },
  {
    method: "get-file-fragment",
    capability: "view",
    scope: { queryFileParams: ["file-id"], bodyFileParams: ["file-id"] },
    freshGrade: false,
  },
  {
    method: "get-file-object-thumbnails",
    capability: "view",
    scope: { queryFileParams: ["file-id"], bodyFileParams: ["file-id"] },
    freshGrade: false,
  },
  {
    method: "get-page",
    capability: "view",
    scope: { queryFileParams: ["file-id"], bodyFileParams: ["file-id"] },
    freshGrade: false,
  },
  {
    method: "get-file-data-for-thumbnail",
    capability: "view",
    scope: { queryFileParams: ["file-id"], bodyFileParams: ["file-id"] },
    freshGrade: false,
  },

  // --- Boot reads: the caller's own profile, and the file's one team ---
  // The workspace cannot render until it knows who the caller is and what the
  // file's team enables (features + the caller's permissions). Both are read here
  // instead of via get-profile-with-teams / get-teams, which would enumerate the
  // user's whole board set — the plural reads stay denied.
  //
  // get-profile names nothing but the injected credential, which the gateway sets
  // to THIS user's own provisioned profile: it can never answer with another's.
  { method: "get-profile", capability: "view", scope: {}, scopeKind: "self", freshGrade: false },
  // get-team is scoped to the ticket's team, the same way file reads are scoped to
  // root — a ticket for board A cannot read board B's team. It returns one team's
  // features and the caller's permissions in it, and no file list.
  {
    method: "get-team",
    capability: "view",
    scope: {},
    scopeKind: "team",
    teamParams: { queryParams: ["id"], bodyParams: ["id"] },
    freshGrade: false,
  },
  // get-font-variants returns the team's custom fonts, which the workspace fetches
  // on boot to render text. Team-scoped exactly like get-team — a ticket for one
  // board cannot read another team's fonts — and named by `team-id` not `id`.
  {
    method: "get-font-variants",
    capability: "view",
    scope: {},
    scopeKind: "team",
    teamParams: { queryParams: ["team-id"], bodyParams: ["team-id"] },
    freshGrade: false,
  },

  // --- The single document mutator ---
  {
    method: "update-file",
    capability: "edit",
    scope: { queryFileParams: ["id"], bodyFileParams: ["id"] },
    freshGrade: true,
  },

  // --- Media, written while editing ---
  {
    method: "upload-file-media-object",
    capability: "edit",
    scope: { queryFileParams: ["file-id"], bodyFileParams: ["file-id"] },
    freshGrade: true,
  },
  {
    method: "create-file-object-thumbnail",
    capability: "edit",
    scope: { queryFileParams: ["file-id"], bodyFileParams: ["file-id"] },
    freshGrade: true,
  },
  // Takes object-ids of the form "<file-id>/<page-id>/<frame-id>/<tag>" and no
  // file-id field at all, so its scope comes from parsing that prefix.
  {
    method: "delete-file-object-thumbnails",
    capability: "edit",
    scope: { indirectResourceParams: ["object-ids"] },
    freshGrade: true,
  },
];

/** Method → entry, or undefined when the method is denied. */
const BY_METHOD = new Map(POLICY.map((entry) => [entry.method, entry]));

export const lookup = (method: string): PolicyEntry | undefined => BY_METHOD.get(method);

/**
 * Methods the editor is known to issue that are deliberately DENIED, with the
 * reason. Kept as data rather than as a comment so the capture test can tell
 * "we decided against this" apart from "we have never seen this" — the second
 * needs review, the first does not.
 */
export const DENIED_WITH_REASON: ReadonlyMap<string, string> = new Map([
  [
    "get-teams",
    "enumerates every team the profile belongs to; the editor only needs the one team's features, which the file-local viewer team supplies",
  ],
  ["get-team-members", "returns every member's profile including email"],
  ["get-team-users", "accepts a file-id and answers with team users — a file→team widening"],
  ["get-team-shared-files", "enumerates the team's shared libraries"],
  ["search-files", "cross-file enumeration by definition"],
  ["get-project", "project-scoped; the editor's use of it is cosmetic"],
  [
    "get-view-only-bundle",
    "returns the team row, the full member roster with cleartext emails, existing share-link ids, and complete linked-library data on a mere file read",
  ],
  [
    "export-binfile",
    "honours a client-supplied include-libraries flag and dumps every transitive library with no per-library check",
  ],
  ["get-file-info", "declared with auth disabled upstream — an existence oracle for any file id"],
  ["get-library-file-references", "lists sibling files that consume a library"],
  [
    "create-share-link",
    "would mint a credential that outlives the session and escapes the gateway",
  ],
  ["delete-share-link", "share links are not part of the embedded surface"],
  ["rename-file", "board naming belongs to Chat, not to the embedded editor"],
  ["set-file-shared", "library sharing is a control-plane decision"],
  ["delete-file", "board lifecycle belongs to the design service"],
  [
    "clone-file-media-object",
    "dereferences a source media id whose owning file it never checks; not needed on the open-and-edit path",
  ],
  [
    "create-comment",
    "board-kit owns comments; Penpot's comment surface is a second, unscoped system",
  ],
  ["get-comment-threads", "board-kit owns comments"],
  ["get-profiles-for-file-comments", "board-kit owns comments"],
  ["create-file-snapshot", "versioning is a design-service concern, not an editor one"],
  ["restore-file-snapshot", "versioning is a design-service concern, not an editor one"],
  [
    "get-file-libraries",
    "the editor needs it, but its response names linked-library files outside the ticket's scope — allowing it requires filtering the response, which is not built. Denied until it is, rather than allowed with a filter flag nothing honours",
  ],
  [
    "update-profile-props",
    "persists the caller's own editor UI prefs; not on the open-and-edit path, answered with a no-op empty stub",
  ],
]);

/**
 * A benign, EMPTY response for methods the editor issues on boot that are DENIED
 * at the data level (each is also in DENIED_WITH_REASON) but that we answer with
 * an empty collection/map instead of a 403 — so the embedded editor renders
 * QUIETLY instead of logging a failed request, while NOTHING sensitive leaves (an
 * empty result carries no data). Still a denial: the call never reaches Penpot;
 * only the SHAPE of the refusal changes. Bodies are transit+json empties — `[]`
 * is an empty vector, `["^ "]` an empty map.
 */
export const QUIET_DENY_STUBS: ReadonlyMap<string, string> = new Map([
  ["get-comment-threads", "[]"],
  ["get-profiles-for-file-comments", '["^ "]'],
  ["get-team-members", "[]"],
  ["get-file-libraries", "[]"],
  ["get-project", '["^ "]'],
  ["update-profile-props", '["^ "]'],
]);
