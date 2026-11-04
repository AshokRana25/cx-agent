// Load .env if it exists (Node 20.12+ built-in, no dotenv dependency).
import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");
