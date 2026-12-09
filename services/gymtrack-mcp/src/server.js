import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { SUPABASE_ANON_KEY_ENV, resolveSupabaseAnonKey } from './supabase.js';

const config = loadConfig();

// The caller-resolution read is USER-scoped, so the service needs the
// project's anon key. Without it the service cannot resolve a caller at all,
// and the failure would otherwise surface as a bare 500 on the first
// authorize request. Fail at boot with a clear message instead, so a deploy
// target that is missing the env var fails the deploy rather than serving a
// broken OAuth flow.
const anonKey = resolveSupabaseAnonKey(process.env);
if (!anonKey.ok) {
  console.error(
    `[gymtrack-mcp] ${SUPABASE_ANON_KEY_ENV} is not set. It is required for the user-scoped caller read ` +
      `(services/gymtrack-mcp/src/supabase.js). Set it on the deployed app, e.g. ` +
      `\`fly secrets set ${SUPABASE_ANON_KEY_ENV}=<anon key> -a <app>\`.`
  );
  process.exit(1);
}

const app = createApp({ config });

app.listen(config.port, '0.0.0.0', () => {
  console.log(`gymtrack-mcp listening on 0.0.0.0:${config.port}`);
});
