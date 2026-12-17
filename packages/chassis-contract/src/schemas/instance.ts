import { z } from 'zod';
import { KNOWN_AUTH_METHODS } from '../seams.js';
import { toolEntitlementsSchema } from '../entitlements.js';

/**
 * GET /api/v1/instance — unauthenticated, cacheable discovery. This is what
 * CLIs and MCP clients read to route: which auth methods exist, whether
 * first-boot setup is still pending, and what the instance is.
 */
export const instanceInfoSchema = z.object({
  name: z.string(),
  instanceId: z.string().nullable(),
  edition: z.string(),
  version: z.string(),
  apiVersion: z.literal('v1'),
  setupRequired: z.boolean(),
  auth: z.object({
    // Open enum (ADR 003): the enum documents the known vocabulary, the
    // string branch keeps older clients parsing newer instances. Clients
    // ignore entries they do not recognize.
    methods: z.array(z.enum(KNOWN_AUTH_METHODS).or(z.string())),
    passwordReset: z.boolean(),
    emailChange: z.boolean(),
    twoFactor: z.boolean(),
    /**
     * The URL of the Antasphere hub this site federates to (cloud edition
     * ONLY): its HUB_ISSUER_URL in `hubUrlOf`'s form, the scheme, the host
     * (case-folded, port kept) and the path without its trailing slashes, no
     * query, no fragment. ABSENT on oss, so the self-hosted discovery bytes
     * stay unchanged. A CLI signs in with the login it holds at this hub, and
     * sends a hub key to that login's own hub and nowhere else: the site's
     * word only chooses among the person's own logins.
     */
    hub: z.string().optional(),
    /**
     * Hub SSO client hints (cloud edition ONLY — absent on oss, where the
     * discovery wire shape stays byte-identical). The hint cookie is a
     * dashboard-side HINT for the silent auto-connect (attempt vs don't),
     * NEVER a security input: the hub sets it, this tool reads it
     * client-side and clears it on logout / login_required
     * (internal/federation.md, cross-repo contract).
     */
    sso: z
      .object({
        hintCookieName: z.string(),
        hintCookieDomain: z.string()
      })
      .optional()
  }),
  features: z.object({
    mcp: z.boolean(),
    oauth: z.boolean(),
    files: z.boolean(),
    /**
     * `true` while the operator's FILES_DIRECT_UPLOAD switch is on (2.2.0):
     * a client sends file bytes straight to the bucket through
     * `POST /files/direct-uploads`. ABSENT otherwise, never false, so an
     * instance without the switch serves the same discovery bytes as before.
     */
    directUpload: z.boolean().optional()
  }),
  /**
   * `true` while the operator's DEMO_SIGN_IN switch is on (self-hosted
   * edition only): demo links sign people in here, and the dashboard shows
   * every signed-in person a banner saying so. ABSENT otherwise, never false,
   * so an instance without the switch serves the same discovery bytes as
   * before it existed.
   */
  demoSignIn: z.boolean().optional(),
  /**
   * `true` when this cloud instance is a RESTRICTED tool (the operator's
   * TOOL_RESTRICTED switch, PRDCT-2947): organizations that open it are
   * granted by Antasphere, and `POST /workspaces` refuses here. A CLI reads
   * it to say so before offering to create one. ABSENT otherwise, never
   * false, so the self-hosted discovery bytes are unchanged.
   */
  restricted: z.boolean().optional(),
  /**
   * The tool's own CLI package (cloud edition, PRDCT-3312): present only when
   * the instance was released with it (`CLI_PACKAGE_DIR`), naming the npm
   * package `POST /cli/package` serves and its version. The `team` command
   * reads it to know what it installs and whether to update. ABSENT
   * otherwise, so older discovery bytes are unchanged.
   */
  cli: z.object({ name: z.string(), version: z.string() }).optional(),
  /**
   * What this version of the tool declares for the billing rail (its priced
   * actions with their default credits, its limits and features per tier):
   * the hub seeds its price book and its plan entitlements from it, staff
   * read what a version declares, and a client reads the limit it will be
   * held to (the CLI's upfront refusal with the right number). Optional on
   * the wire so a client keeps parsing an instance from before the rail.
   */
  entitlements: toolEntitlementsSchema.optional(),
  /**
   * Where this instance sends its people for the docs (PRDCT-4110): the
   * tool's section, `<site>/<slug>`, on the docs site the operator named
   * (`DOCS_SITE_URL`; the public site by default, the team stack's Handbook).
   * The dashboard's Docs card, the first-run welcome and the agent prompt
   * open it, so one setting moves every link. Optional on the wire so a
   * client keeps parsing an instance from before 1.9.0, and falls back to
   * the public site itself.
   */
  docs: z.object({ url: z.url() }).optional()
});
export type InstanceInfo = z.infer<typeof instanceInfoSchema>;
