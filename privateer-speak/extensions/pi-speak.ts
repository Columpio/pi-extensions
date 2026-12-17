// Explyt entry: same extension, config at ~/.explyt/speak.json.
// The silero-local provider (see speak.json) auto-spawns its local server.
import { homedir } from "node:os";
import { join } from "node:path";
import { makePiSpeakExtension } from "../src/index.ts";

export default makePiSpeakExtension({ configFile: join(homedir(), ".explyt", "speak.json") });
