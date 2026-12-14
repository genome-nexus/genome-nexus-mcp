/** Name and version reported to MCP clients. Kept in step with package.json by test/meta.test.ts. */
export const SERVER_NAME = 'genome-nexus-mcp';
export const SERVER_VERSION = '0.0.0';

/** E8: stated in the server instructions and annotate_variant's description. */
export const RESEARCH_USE = 'For research use only; not a diagnostic device. Do not use its output for clinical decisions.';

/** B7: stated in the instructions and in every description of a tool that takes coordinates. */
export const WRONG_BUILD =
  'Coordinates mean different variants on GRCh37 and GRCh38, and a wrong build can annotate silently when the reference base happens to match, so confirm the build with the user when the variant\'s source does not state it.';
