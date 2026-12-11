import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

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
});
