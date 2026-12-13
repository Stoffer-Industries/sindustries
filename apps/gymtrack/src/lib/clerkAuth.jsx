import { clerkSessionToken } from './clerkSessionToken.js';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useSession, useUser, useSignIn, useSignUp, useClerk } from '@clerk/react';
import { AuthContext } from './authContext.jsx';
import { getClerkPublishableKey } from './clerkConfig.js';
import { setSupabaseAccessTokenGetter, supabase } from './supabase.js';
import {
  clearClerkSsoDestination,
  clerkSsoCallbackUrlFor,
  rememberClerkSsoDestination
} from './clerkSsoDestination.js';
import { reportAuthError } from './browserTelemetry.js';

const AUTH_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Best-effort extraction of a Clerk error code + status for the browser
 * telemetry surface. The Clerk envelope is documented at
 * https://clerk.com/docs/custom-flows/error-handling — `error?.errors[0]?.code`
 * is the canonical machine-readable code (e.g. `invalid_credentials`,
 * `needs_client_trust`), and `error?.status` is the HTTP status when
 * the SDK surfaces one. We never send the raw message to telemetry
 * (the user-facing longMessage can leak internal context); the safe
 * code is the smallest signal that still tells Quinn which code path
 * failed. The envelope itself never reaches the telemetry serializer —
 * it is reduced to the code + status here and only that context is
 * reported (see the context-only contract on `reportAuthError`).
 */
function clerkSafeErrorCode(error) {
  return error?.errors?.[0]?.code ?? error?.code ?? null;
}

function clerkSafeStatus(error) {
  return error?.status != null ? String(error.status) : null;
}

function reportClerkError(error, operation) {
  // Context-only by contract: the Clerk envelope is reduced to the
  // safe code + status here, and only that context is reported. The
  // envelope never reaches the telemetry serializer, so no message,
  // stack, email or session token can be derived from it.
  reportAuthError({
    provider: 'clerk',
    operation,
    errorCode: clerkSafeErrorCode(error),
    status: clerkSafeStatus(error)
  });
}

/**
 * Clerk-backed AuthProvider. Activated when VITE_AUTH_PROVIDER === 'clerk'.
 *
 * Wraps Clerk's React hooks behind the same `{ session, user, loading,
 * signIn, signUp, signOut }` interface that SupabaseAuthProvider exposes,
 * so consumers (`useAuth`) can render under either backend without
 * branching on identity provider.
 *
 * Session shape (synchronous view):
 *   - `session` is `{ accessToken, user }` where accessToken is the most
 *     recently issued Clerk session JWT (nullable until Clerk finishes
 *     loading) and user carries the Clerk `userId` plus the primary email.
 *   - `session.user.id` is the Clerk subject (e.g. `user_2abc…`). The
 *     supabase.js bridge injects `session.accessToken` as the bearer token
 *     on every request; Supabase Third-Party Auth verifies the Clerk
 *     signature and resolves `auth.uid()` to the same Clerk subject at the
 *     RLS boundary, so downstream queries that read `session.user.id` keep
 *     working against `public.profiles.id` once Phase 4's first-login
 *     linking populates that table.
 *   - `loading` mirrors Clerk's `isLoaded` flag for both user and session.
 *   - `signIn`/`signUp` map Clerk's email+password flows to the Supabase
 *     envelope shape (`{ data, error }`) so existing call-sites in
 *     LoginScreen / SignUpPage stay unchanged.
 *   - `signOut` calls Clerk's `signOut()`.
 *
 * The ClerkProvider that supplies these hooks MUST be mounted above this
 * provider in main.jsx — see apps/gymtrack/src/main.jsx, where the
 * dispatcher wraps the tree in `<ClerkProvider publishableKey=…>` when
 * the flag is on.
 *
 * If VITE_AUTH_PROVIDER === 'clerk' but the publishable key is missing,
 * `getClerkPublishableKey()` throws so the misconfiguration surfaces at
 * app start rather than during the first auth attempt.
 */
export function ClerkAuthProvider({ children }) {
  // Validate the publishable key at module load so a missing key fails
  // fast. getClerkPublishableKey() is a no-throw reader when the key is
  // present; it throws only on missing/invalid values.
  getClerkPublishableKey();

  const { isLoaded: sessionLoaded, session: clerkSession } = useSession();
  const { isLoaded: userLoaded, user } = useUser();
  const { signIn: clerkSignIn } = useSignIn();
  const { signUp: clerkSignUp } = useSignUp();
  const { signOut: clerkSignOut } = useClerk();

  const loading = !sessionLoaded || !userLoaded;

  /**
   * Latest Clerk session JWT. Refreshed automatically by Clerk on token
   * rotation; supabase.js's `accessToken` accessor pulls this each
   * request so rotated tokens propagate without a manual refresh cycle.
   * Null until Clerk finishes loading.
   */
  const accessToken = clerkSessionToken(clerkSession);

  /**
   * Synthesise a Supabase-shaped session object from Clerk's hooks so
   * downstream code that reads `session.user.id` (e.g. to verify the
   * authenticated subject against RLS) gets the Clerk `userId` without
   * branching on provider.
   */
  const session = useMemo(() => {
    if (!clerkSession || !user) return null;
    return {
      accessToken,
      user: {
        id: user.id,
        email: user.primaryEmailAddress?.emailAddress ?? null,
        clerkUserId: user.id
      }
    };
  }, [clerkSession, user, accessToken]);

  /**
   * Email + password sign-in. Identifies the account first so the app uses
   * a factor Clerk actually exposes for that user. Password-enabled accounts
   * continue through the password factor. Accounts imported from Google with
   * no Clerk password fall back to their supported email-code factor instead
   * of submitting an invalid password strategy.
   *
   * The returned verification mode tells LoginScreen whether a submitted
   * email code completes the first factor or Clerk's client-trust challenge;
   * both flows reuse the same code-entry form but must call different Clerk
   * methods.
   */
  const signIn = useCallback(
    async (email, password) => {
      try {
        // The identifier step identifies the account so the app can use a
        // factor Clerk actually exposes for that user. It carries no
        // destination: Clerk's `create` takes no redirect URL for an
        // identifier sign-in, and the cross-app destination is applied by
        // the caller once the sign-in completes.
        const { error: identifyError } = await clerkSignIn.create({
          identifier: email
        });
        if (identifyError) {
          // An unknown or malformed identifier is an explicitly handled
          // authentication failure, so it belongs in the browser telemetry
          // surface like every other sign-in failure. It used to return
          // early without a report, which meant the most common sign-in
          // failure (a typo'd or unregistered address) produced no
          // telemetry at all and AC1 could not be evidenced from a real
          // sign-in attempt.
          reportClerkError(identifyError, 'signin_identify');
          return { data: null, error: new Error(clerkErrorMessage(identifyError, 'Sign-in failed.')) };
        }

        const supportedFirstFactors = clerkSignIn.supportedFirstFactors ?? [];
        const supportsPassword = supportedFirstFactors.some(
          (factor) => factor.strategy === 'password'
        );
        const supportsEmailCode = supportedFirstFactors.some(
          (factor) => factor.strategy === 'email_code'
        );

        if (!supportsPassword) {
          if (!supportsEmailCode) {
            const supportsGoogle = supportedFirstFactors.some(
              (factor) => factor.strategy === 'oauth_google'
            );
            return {
              data: null,
              error: new Error(
                supportsGoogle
                  ? 'This account uses Google sign-in. Choose “Continue with Google” above.'
                  : 'This account does not support password sign-in. Choose another sign-in method.'
              )
            };
          }

          const { error: emailCodeError } = await clerkSignIn.emailCode.sendCode();
          if (emailCodeError) {
            return {
              data: null,
              error: new Error(clerkErrorMessage(emailCodeError, 'Could not send the verification code.'))
            };
          }
          return {
            data: { needsVerification: true, verificationMode: 'first_factor_email_code' },
            error: null
          };
        }

        const { error } = await clerkSignIn.password({ password });
        if (error) {
          reportClerkError(error, 'signin');
          return { data: null, error: new Error(clerkErrorMessage(error, 'Sign-in failed.')) };
        }
        if (clerkSignIn.status === 'complete') {
          const { error: finalizeError } = await clerkSignIn.finalize();
          if (finalizeError) {
            reportClerkError(finalizeError, 'signin_finalize');
            return {
              data: null,
              error: new Error(clerkErrorMessage(finalizeError, 'Sign-in failed.'))
            };
          }
          return { data: { session: clerkSignIn.createdSessionId }, error: null };
        }
        if (clerkSignIn.status === 'needs_client_trust') {
          const supportsEmailCode = clerkSignIn.supportedSecondFactors?.some(
            (factor) => factor.strategy === 'email_code'
          );
          if (!supportsEmailCode) {
            return {
              data: null,
              error: new Error('This browser needs an additional verification method that is not available.')
            };
          }
          const { error: verificationError } = await clerkSignIn.mfa.sendEmailCode();
          if (verificationError) {
            reportClerkError(verificationError, 'signin_mfa_send');
            return {
              data: null,
              error: new Error(clerkErrorMessage(verificationError, 'Could not send the verification code.'))
            };
          }
          return {
            data: { needsVerification: true, verificationMode: 'client_trust_email_code' },
            error: null
          };
        }
        // First-factor succeeded but additional steps required (e.g. 2FA,
        // email link verification). Surface the prepared state so the UI
        // can branch; today's LoginScreen treats this as an error, which
        // matches the Supabase email-not-confirmed-equivalent behaviour
        // until the UI gains 2FA code field support.
        return {
          data: null,
          error: new Error(
            `Additional sign-in steps required (status=${clerkSignIn.status}). ` +
              'Quinn: enable the 2FA code form on LoginScreen to handle this path.'
          )
        };
      } catch (err) {
        // Clerk errors carry `.errors[0].longMessage` for user-facing
        // rendering. Map to plain Error so LoginScreen's `error.message`
        // access keeps working.
        reportClerkError(err, 'signin_throw');
        return { data: null, error: new Error(clerkErrorMessage(err, 'Sign-in failed.')) };
      }
    },
    [clerkSignIn]
  );

  const verifySignInCode = useCallback(
    async (code, verificationMode) => {
      try {
        const verification =
          verificationMode === 'first_factor_email_code'
            ? clerkSignIn.emailCode.verifyCode({ code })
            : clerkSignIn.mfa.verifyEmailCode({ code });
        const { error } = await verification;
        if (error) {
          reportClerkError(error, 'verify_signin_second_factor');
          return {
            data: null,
            error: new Error(clerkErrorMessage(error, 'Verification failed.'))
          };
        }
        if (clerkSignIn.status !== 'complete') {
          return {
            data: null,
            error: new Error('Additional sign-in verification is still required.')
          };
        }
        const { error: finalizeError } = await clerkSignIn.finalize();
        if (finalizeError) {
          reportClerkError(finalizeError, 'verify_signin_second_factor_finalize');
          return {
            data: null,
            error: new Error(clerkErrorMessage(finalizeError, 'Sign-in failed.'))
          };
        }
        return { data: { session: clerkSignIn.createdSessionId }, error: null };
      } catch (err) {
        reportClerkError(err, 'verify_signin_second_factor_throw');
        return { data: null, error: new Error(clerkErrorMessage(err, 'Verification failed.')) };
      }
    },
    [clerkSignIn]
  );

  /**
   * Email + password sign-up. Maps Clerk's `signUp.create({ emailAddress,
   * password })` to `{ data, error }`.
   *
   * When the new account still needs its email address verified, Clerk has
   * sent a one-time code and NO session exists yet. The envelope says so
   * explicitly — `data.needsVerification === true` with
   * `data.verificationMode === 'signup_email_code'` — so SignUpPage renders
   * the code-entry step instead of navigating to a protected route that
   * bounces the user straight back to /login (task 6e9410d5).
   *
   * When a session is issued immediately, `data.needsVerification` is
   * false, so callers branch on one field regardless of identity provider.
   */
  const signUp = useCallback(
    async (email, password) => {
      try {
        const { error } = await withTimeout(
          clerkSignUp.password({
            emailAddress: email,
            password
          }),
          AUTH_REQUEST_TIMEOUT_MS,
          'Security check timed out. Please retry.'
        );
        if (error) {
          reportClerkError(error, 'signup');
          return { data: null, error: new Error(clerkErrorMessage(error, 'Sign-up failed.')) };
        }
        if (clerkSignUp.status === 'complete') {
          const { error: finalizeError } = await clerkSignUp.finalize();
          if (finalizeError) {
            reportClerkError(finalizeError, 'signup_finalize');
            return {
              data: null,
              error: new Error(clerkErrorMessage(finalizeError, 'Sign-up failed.'))
            };
          }
          return {
            data: { user: clerkSignUp.createdUserId, needsVerification: false },
            error: null
          };
        }
        // Status === 'missing_requirements' | 'abandoned' etc. — Clerk has
        // created the account but the address is not verified yet, so no
        // session exists. The prepare call below sends the one-time code;
        // report that a verification step is required so SignUpPage can ask
        // for it (task 6e9410d5).
        const verificationError = await clerkSignUpPrepareEmailAddressVerification(clerkSignUp);
        if (verificationError) {
          reportClerkError(verificationError, 'signup_prepare_verification');
          return {
            data: null,
            error: new Error(clerkErrorMessage(verificationError, 'Sign-up failed.'))
          };
        }
        return {
          data: { needsVerification: true, verificationMode: 'signup_email_code' },
          error: null
        };
      } catch (err) {
        if (err?.name === 'AuthRequestTimeoutError') {
          await clerkSignUp.reset().catch(() => {});
        }
        reportClerkError(err, 'signup_throw');
        return { data: null, error: new Error(clerkErrorMessage(err, 'Sign-up failed.')) };
      }
    },
    [clerkSignUp]
  );

  /**
   * Verify the one-time code that was emailed when the account was created.
   *
   * The code lives on the Clerk `signUp` resource (not the `signIn`
   * resource), so it is a distinct method from `verifySignInCode` — the
   * two provider resources model different code types, and folding them
   * together would put a provider-shaped switch in the shared contract.
   *
   * Contract: `verifySignUpCode(code) -> { data: { session }, error }`.
   * The page never passes the email address; Clerk already owns the
   * pending sign-up attempt, so the view stays provider-agnostic.
   */
  const verifySignUpCode = useCallback(
    async (code) => {
      try {
        const { error } = await clerkSignUp.verifications.verifyEmailCode({ code });
        if (error) {
          reportClerkError(error, 'verify_signup_code');
          return {
            data: null,
            error: new Error(clerkErrorMessage(error, 'Verification failed.'))
          };
        }
        if (clerkSignUp.status !== 'complete') {
          return {
            data: null,
            error: new Error('Additional sign-up verification is still required.')
          };
        }
        const { error: finalizeError } = await clerkSignUp.finalize();
        if (finalizeError) {
          reportClerkError(finalizeError, 'verify_signup_code_finalize');
          return {
            data: null,
            error: new Error(clerkErrorMessage(finalizeError, 'Sign-up failed.'))
          };
        }
        return { data: { session: clerkSignUp.createdSessionId }, error: null };
      } catch (err) {
        reportClerkError(err, 'verify_signup_code_throw');
        return { data: null, error: new Error(clerkErrorMessage(err, 'Verification failed.')) };
      }
    },
    [clerkSignUp]
  );

  const signOut = useCallback(async () => {
    try {
      await clerkSignOut();
      return { error: null };
    } catch (err) {
      reportClerkError(err, 'signout');
      const message =
        err?.errors?.[0]?.longMessage ?? err?.message ?? 'Sign-out failed.';
      return { error: new Error(message) };
    }
  }, [clerkSignOut]);

  /**
   * OAuth redirect entrypoint. Clerk implementation calls
   * `clerkSignIn.sso` with the matching strategy;
   * Clerk's hosted account portal performs the actual consent screen
   * and handles the redirect. The call returns void on success — the
   * browser is already navigating to Clerk — so we synthesise the
   * `{ data, error, providerDisabled }` envelope for caller parity
   * with the Supabase implementation.
   *
   * The strategy map is the single source of truth for "GymTrack
   * provider name -> Clerk OAuth strategy". Quinn can extend it as
   * Apple / GitHub / etc. come online.
   */
  const startOAuthRedirect = useCallback(
    async (provider, redirectPath = '/workout') => {
      const strategy = clerkStrategyForProvider(provider);
      // Clerk uses redirectUrl for a normal successful OAuth sign-in and
      // redirectCallbackUrl only when additional requirements are needed.
      // Both must therefore point at our callback: otherwise a normal Google
      // sign-in skips HandleSSOCallback entirely and lands at GymTrack's
      // local /workout route before the cross-app destination is consumed.
      // The callback URL is same-origin; the approved external destination
      // travels in its validated query parameter and is handled by the
      // callback page after Clerk completes the session.
      const redirectUrl = clerkSsoCallbackUrlFor(redirectPath);
      const redirectCallbackUrl = redirectUrl;
      try {
        // Inside the try: the destination write is best-effort storage and
        // must never escape as an unhandled rejection (task 7e7826c5).
        rememberClerkSsoDestination(redirectPath);
        const { error } = await clerkSignIn.sso({
          strategy,
          redirectUrl,
          redirectCallbackUrl
        });
        if (error) {
          clearClerkSsoDestination();
          reportClerkError(error, `oauth_${provider}`);
          return {
            data: null,
            error: new Error(clerkErrorMessage(error, 'OAuth redirect failed.')),
            providerDisabled: false
          };
        }
        // `redirecting` is the provider-agnostic "the browser is navigating"
        // signal. Clerk owns the navigation, so there is no `data.url` here;
        // the shared useOAuthRedirect() hook uses this flag to show
        // intermediate feedback and to bound the silent-no-op case.
        return {
          data: { provider, redirecting: true },
          error: null,
          providerDisabled: false
        };
      } catch (err) {
        clearClerkSsoDestination();
        reportClerkError(err, `oauth_${provider}_throw`);
        return {
          data: null,
          error: new Error(clerkErrorMessage(err, 'OAuth redirect failed.')),
          providerDisabled: false
        };
      }
    },
    [clerkSignIn]
  );

  /**
   * Bridge for supabase.js: returns the latest Clerk session JWT so
   * supabase-js's `accessToken` callback can read it before each
   * request. Returns null when Clerk is loading or no session exists;
   * supabase-js treats null as "no bearer token, anon request" which
   * is fine for unauthenticated reads.
   */
  const getAccessToken = useCallback(() => accessToken, [accessToken]);

  /**
   * Publish the latest access-token getter into supabase.js so its
   * accessToken callback can resolve to the Clerk session JWT before
   * each request. The ref keeps the published closure stable across
   * re-renders (supabase.js imports the singleton at module load and
   * must see the same getter identity until we publish a new one).
   */
  const publishedGetterRef = useRef(null);
  useEffect(() => {
    if (publishedGetterRef.current !== getAccessToken) {
      publishedGetterRef.current = getAccessToken;
      setSupabaseAccessTokenGetter(getAccessToken);
    }
    return () => {
      if (publishedGetterRef.current === getAccessToken) {
        publishedGetterRef.current = null;
        setSupabaseAccessTokenGetter(null);
      }
    };
  }, [getAccessToken]);

  /**
   * Phase 4 linking — first-post-migration-sign-in side effect.
   *
   * On every Clerk session establish, call
   * `public.link_clerk_user_to_profile(...)` (a SECURITY DEFINER
   * function) with the verified email and the inferred signup source.
   * The function is idempotent:
   *
   *   - **Already linked** (steady state): returns the existing row.
   *   - **Pre-migration match by verified email**: sets
   *     `clerk_user_id` on the legacy row, preserving
   *     `legacy_auth_user_id` for the audit window.
   *   - **Fresh sign-up**: inserts a new `public.profiles` row keyed
   *     by the Clerk subject.
   *
   * Errors are logged but do NOT block sign-in. The user can still use
   * the app on `VITE_AUTH_PROVIDER=clerk`; the only consequence of a
   * failed linking call is that pre-migration workout history is not
   * yet visible (RLS subquery on `workouts` resolves to NULL until the
   * profile row exists). A retry runs on every Clerk session change,
   * so a transient network error self-heals on the next render.
   *
   * The Clerk JWT is sent as the bearer token by supabase.js's
   * `accessToken` callback. Supabase Third-Party Auth verifies it
   * server-side; `auth.jwt()->>'sub'` in the function resolves to the
   * Clerk subject, which the function then compares against
   * `p_clerk_user_id` as the security guard. The function will reject
   * any caller whose `p_clerk_user_id` does not match their own JWT
   * sub, so a signed-in user cannot impersonate another Clerk subject
   * to claim their legacy account.
   *
   * Source-of-truth: docs/specs/migrate-gymtrack-identity-supabase-auth-to-clerk-tech-design.md
   * Phase 4, and the migration
   * apps/gymtrack/supabase/migrations/20261013000000_clerk_phase_4_link_existing_users.sql
   * which defines the function.
   */
  useEffect(() => {
    const clerkSubject = user?.id;
    const primaryEmail = user?.primaryEmailAddress?.emailAddress ?? null;
    const emailVerified =
      user?.primaryEmailAddress?.verification?.status === 'verified';

    // Not yet signed in, or Clerk has not surfaced a primary email
    // address yet (rare but possible while Clerk finishes loading).
    // Skip; the effect re-runs when the user changes.
    if (!clerkSubject || !primaryEmail) {
      return;
    }

    // Infer the signup source from Clerk's user shape so the linked
    // row carries the right `signup_source` audit value. The function
    // accepts these four values: 'google' | 'apple' | 'email_password'
    // | 'clerk_first_login' | 'clerk_import'.
    const externalProvider = user?.externalAccounts?.[0]?.provider ?? null;
    const signupSource = externalAccountToSignupSource(externalProvider, user);

    let cancelled = false;
    supabase
      .rpc('link_clerk_user_to_profile', {
        p_clerk_user_id: clerkSubject,
        p_email: primaryEmail,
        p_email_verified: emailVerified,
        p_signup_source: signupSource
      })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          // Log and continue. The auth flow should not block on the
          // linking side-effect; the next session change retries
          // (the function is idempotent, so the second call is a
          // cheap steady-state read).
          // eslint-disable-next-line no-console
          console.error(
            'gymtrack/clerk-phase-4-linking: rpc failed',
            { code: error.code, message: error.message, details: error.details }
          );
        }
      })
      .catch((err) => {
        if (cancelled) return;
        // eslint-disable-next-line no-console
        console.error('gymtrack/clerk-phase-4-linking: unexpected error', err);
      });

    return () => {
      cancelled = true;
    };
  }, [user?.id, user?.primaryEmailAddress?.emailAddress, user?.primaryEmailAddress?.verification?.status]);

  const value = useMemo(
    () => ({
      session,
      user: session?.user ?? null,
      loading,
      signIn,
      verifySignInCode,
      signUp,
      verifySignUpCode,
      signOut,
      startOAuthRedirect,
      getAccessToken
    }),
    [
      session,
      loading,
      signIn,
      verifySignInCode,
      signUp,
      verifySignUpCode,
      signOut,
      startOAuthRedirect,
      getAccessToken
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * Map a GymTrack OAuth provider name ('google' | 'apple') to the Clerk
 * strategy string expected by `signIn.authenticateWithRedirect`. The
 * Clerk OAuth strategies for social providers use the lower-case
 * provider name with an `oauth_` prefix ('oauth_google', 'oauth_apple').
 *
 * Today only Google is wired (Phase 0 Google OAuth re-registration is
 * live). Apple ships when Quinn wires the Apple Developer account and
 * removes 'apple' from DISABLED_OAUTH_PROVIDERS — the strategy mapping
 * is already in place so the UI can flip on with no further code change.
 */
function clerkStrategyForProvider(provider) {
  if (provider === 'google') return 'oauth_google';
  if (provider === 'apple') return 'oauth_apple';
  throw new Error(`Unsupported OAuth provider: ${provider}`);
}

/**
 * Best-effort kick-off of Clerk's email verification step. Some sign-up
 * flows land in `missing_requirements` with the email verification not yet
 * prepared; calling `prepareEmailAddressVerification` is idempotent and
 * ensures Clerk sends the one-time code so the user can complete the flow
 * out-of-band. Safe to call even when not strictly required.
 */
async function clerkSignUpPrepareEmailAddressVerification(signUpResource) {
  try {
    if (signUpResource?.status === 'missing_requirements') {
      const { error } = await signUpResource.verifications.sendEmailCode();
      return error;
    }
    return null;
  } catch (err) {
    return err;
  }
}

function clerkErrorMessage(error, fallback) {
  return (
    error?.longMessage ??
    error?.errors?.[0]?.longMessage ??
    error?.message ??
    fallback
  );
}

function withTimeout(promise, timeoutMs, message) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = window.setTimeout(() => {
      const error = new Error(message);
      error.name = 'AuthRequestTimeoutError';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => window.clearTimeout(timeoutId));
}

/**
 * Map Clerk's user shape to the `signup_source` value the linking
 * function accepts. The function's check constraint enforces
 * 'google' | 'apple' | 'email_password' | 'clerk_first_login'
 * | 'clerk_import'; anything outside this set is rejected at the
 * database boundary, so this mapper is the single place that maps
 * Clerk's provider strings to the audit value.
 *
 * Clerk's `externalAccounts[].provider` for OAuth is
 * 'oauth_google' | 'oauth_apple' | etc. Email + password sign-up is
 * distinguished by `passwordEnabled` (true if the user has a
 * password on file at Clerk). The default 'clerk_first_login' covers
 * any path we did not classify (e.g. SAML, magic link).
 */
function externalAccountToSignupSource(externalProvider, user) {
  if (externalProvider === 'oauth_google') return 'google';
  if (externalProvider === 'oauth_apple') return 'apple';
  if (user?.passwordEnabled) return 'email_password';
  return 'clerk_first_login';
}
