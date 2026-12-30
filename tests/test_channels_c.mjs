// Iteration C — runs every native-channel test file (Azure / AWS Bedrock /
// Vertex AI / Ollama / Cohere, plus the shared plumbing).
//
//   node tests/test_channels_c.mjs
//
// Each file is also runnable on its own (node tests/test_channel_azure.mjs).
import { fileURLToPath } from 'node:url';
import { runFiles } from './helpers_channels_c.mjs';

const files = [
  'test_channel_common.mjs',
  'test_channel_azure.mjs',
  'test_channel_ollama.mjs',
  'test_channel_cohere.mjs',
  'test_channel_bedrock.mjs',
  'test_channel_vertex.mjs',
].map((name) => fileURLToPath(new URL(`./${name}`, import.meta.url)));

const failed = runFiles(files);
console.log(`\n== ITERATION C: ${files.length - failed}/${files.length} test files passed ==`);
process.exit(failed ? 1 : 0);
