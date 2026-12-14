#!/usr/bin/env node
// Entry point: the MCP server over stdio, or over HTTP when GENOME_NEXUS_TRANSPORT=http (spec §9).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { start } from './main.js';

process.exitCode = await start(process.env, () => new StdioServerTransport());
