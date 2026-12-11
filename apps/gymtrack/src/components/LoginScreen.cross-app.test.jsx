import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';

vi.mock('../lib/supabase.js', () => ({ supabase: { auth: { getUser: vi.fn(), onAuthStateChange: vi.fn() } } }));

const mockSignIn = vi.fn();
const mockVerifySignInCode = vi.fn();
const mockStartOAuthRedirect = vi.fn();
const mockSession = { value: null };
vi.mock('../lib/auth.jsx', () => ({
  useAuth: () => ({
    session: mockSession.value,
    user: null,
    loading: false,
    signIn: mockSignIn,
    verifySignInCode: mockVerifySignInCode,
    signUp: vi.fn(),
    signOut: vi.fn(),
    startOAuthRedirect: mockStartOAuthRedirect
  }),
  AuthProvider: ({ children }) => children
}));

import LoginScreen from './LoginScreen.jsx';

/**
 * Test-only harness: mounts LoginScreen plus a button that triggers a
 * same-path replace navigation, simulating something else (Clerk's loaded
 * client, a later router event) rewriting `location` out from under the
 * mounted page after the destination was already read once at mount.
 */
function LoginScreenWithMutationTrigger() {
  const navigate = useNavigate();
  return (
    <>
      <LoginScreen />
      <button
        type="button"
        data-testid="simulate-location-mutation"
        onClick={() => navigate('/login', { replace: true })}
      >
        simulate a later location rewrite
      </button>
    </>
  );
}

/**
 * The Tasks app and Mission Control send an unauthenticated visitor to
 * this login page with Clerk's `redirect_url`. The visitor must land back
 * in the app that sent them here — not in GymTrack — and must not be
 * offered GymTrack's sign-up (task `ddd2f57d`).
 */
const mockLocationAssign = vi.fn();

function renderLogin(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/login${search}`]}>
      <LoginScreen />
    </MemoryRouter>
  );
}

function renderLoginWithMutationTrigger(search = '') {
  return render(
    <MemoryRouter initialEntries={[`/login${search}`]}>
      <Routes>
        <Route path="/login" element={<LoginScreenWithMutationTrigger />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.value = null;
  vi.stubGlobal('location', { ...window.location, assign: mockLocationAssign });
});

describe('LoginScreen — cross-app sign-in', () => {
  it('hides the GymTrack sign-up link when the visitor came from another app', () => {
    renderLogin('?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F');
    expect(screen.queryByTestId('login-create-account')).not.toBeInTheDocument();
  });

  it('keeps the sign-up link for an ordinary GymTrack visitor', () => {
    renderLogin();
    expect(screen.getByTestId('login-create-account')).toBeInTheDocument();
  });

  it('signs in and returns the visitor to the app that sent them here', async () => {
    mockSignIn.mockResolvedValueOnce({ data: { session: 'sess_1' }, error: null });
    const user = userEvent.setup();
    renderLogin('?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F');

    await user.type(screen.getByTestId('login-email'), 'tom@example.com');
    await user.type(screen.getByTestId('login-password'), 'password');
    await user.click(screen.getByTestId('login-submit'));

    expect(mockSignIn).toHaveBeenCalledWith('tom@example.com', 'password');
    expect(mockLocationAssign).toHaveBeenCalledWith('https://tasks.sindustries.co.nz/');
  });

  it('sends the provider round trip to the app that sent the visitor here', async () => {
    mockStartOAuthRedirect.mockResolvedValueOnce({ data: { provider: 'google' }, error: null });
    const user = userEvent.setup();
    renderLogin('?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F');

    await user.click(screen.getByTestId('login-google'));

    expect(mockStartOAuthRedirect).toHaveBeenCalledWith('google', 'https://tasks.sindustries.co.nz/');
  });

  it('returns an already signed-in visitor to the app that sent them here', () => {
    mockSession.value = { user: { id: 'user_1' } };
    renderLogin('?redirect_url=https%3A%2F%2Ftasks.sindustries.co.nz%2F');

    expect(mockLocationAssign).toHaveBeenCalledWith('https://tasks.sindustries.co.nz/');
    expect(screen.queryByTestId('login-create-account')).not.toBeInTheDocument();
  });

  it('refuses an untrusted destination and stays in GymTrack', async () => {
    mockSignIn.mockResolvedValueOnce({ data: { session: 'sess_1' }, error: null });
    const user = userEvent.setup();
    renderLogin('?redirect_url=https%3A%2F%2Fattacker.example%2Fsteal');

    await user.type(screen.getByTestId('login-email'), 'tom@example.com');
    await user.type(screen.getByTestId('login-password'), 'password');
    await user.click(screen.getByTestId('login-submit'));

    expect(mockSignIn).toHaveBeenCalledWith('tom@example.com', 'password');
    expect(mockLocationAssign).not.toHaveBeenCalled();
    // The sign-up link stays: an untrusted destination is not a cross-app
    // visitor, so this is an ordinary GymTrack sign-in.
    expect(screen.getByTestId('login-create-account')).toBeInTheDocument();
  });

  it('recognises a cross-app visitor even when Clerk put redirect_url inside the hash route (production regression, 2026-12-11)', () => {
    // Verified live against production on 2026-12-11: Mission Control's
    // clerk.redirectToSignIn() landed the visitor on
    // /login#/?redirect_url=... — location.search was empty and the whole
    // query lived inside the hash — so the first cut of this fix (reading
    // only location.search) never saw the destination at all: "Create an
    // account" kept showing and no redirect happened.
    mockSession.value = { user: { id: 'user_1' } };
    renderLogin('#/?redirect_url=https%3A%2F%2Fmission-control.sindustries.co.nz%2F');

    expect(mockLocationAssign).toHaveBeenCalledWith('https://mission-control.sindustries.co.nz/');
    expect(screen.queryByTestId('login-create-account')).not.toBeInTheDocument();
  });

  it('keeps the destination captured at mount even if the location is later rewritten (production report, 2026-12-11 20:40 NZDT: create-account was hidden but the post-sign-in redirect still landed in GymTrack)', async () => {
    // The hash-route fix alone was not enough: Tom reported the sign-up
    // link correctly hidden (proving the destination WAS read at mount)
    // but a successful sign-in still landed on GymTrack instead of
    // Mission Control. The destination must survive anything that
    // rewrites `location` between mount and the moment the user submits
    // the form — a same-path replace navigation is the sharpest version
    // of that: the matched route (and therefore this component) does not
    // remount, but `useLocation()` reports a new, hash-free location.
    mockSignIn.mockResolvedValueOnce({ data: { session: 'sess_1' }, error: null });
    const user = userEvent.setup();
    renderLoginWithMutationTrigger(
      '#/?redirect_url=https%3A%2F%2Fmission-control.sindustries.co.nz%2F'
    );

    // Confirm the destination was read correctly at mount.
    expect(screen.queryByTestId('login-create-account')).not.toBeInTheDocument();

    // Something else rewrites the location out from under the mounted
    // page — without a hash, without redirect_url.
    await user.click(screen.getByTestId('simulate-location-mutation'));

    // The captured destination must not have been lost by the rewrite:
    // the sign-up link must still be hidden, and a successful sign-in
    // must still return to Mission Control, not fall back to GymTrack.
    expect(screen.queryByTestId('login-create-account')).not.toBeInTheDocument();

    await user.type(screen.getByTestId('login-email'), 'tom@example.com');
    await user.type(screen.getByTestId('login-password'), 'password');
    await user.click(screen.getByTestId('login-submit'));

    expect(mockSignIn).toHaveBeenCalledWith('tom@example.com', 'password');
    expect(mockLocationAssign).toHaveBeenCalledWith('https://mission-control.sindustries.co.nz/');
  });
});
