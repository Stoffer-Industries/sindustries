import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';

const authState = vi.hoisted(() => ({ isLoaded: true, session: null }));

vi.mock('@clerk/react', () => ({
  useSession: () => authState,
  HandleSSOCallback: ({ navigateToApp }) => (
    <button
      onClick={() =>
        navigateToApp({
          // Model Clerk's helper as local-only: an external URL must never
          // be sent through it, or the callback can fall back to GymTrack.
          decorateUrl: (value) => (value.startsWith('http') ? '/workout' : value)
        })
      }
    >
      finish SSO
    </button>
  )
}));

import ClerkSsoCallback from './ClerkSsoCallback.jsx';
import { rememberClerkSsoDestination } from '../lib/clerkSsoDestination.js';

const mockLocationAssign = vi.fn();

/**
 * Test-only harness: mounts ClerkSsoCallback plus a button that performs a
 * same-path replace navigation, simulating Clerk's own OAuth-completion
 * work stripping its query params from the URL \u2014 which the mocked
 * HandleSSOCallback below invokes navigateToApp AFTER, mirroring Clerk's
 * real async lifecycle on this page.
 */
function CallbackWithMutationTrigger() {
  const navigate = useNavigate();
  return (
    <>
      <ClerkSsoCallback />
      <button
        type="button"
        onClick={() => navigate('/sso-callback', { replace: true })}
      >
        simulate Clerk stripping its query params
      </button>
    </>
  );
}

beforeEach(() => {
  authState.session = null;
  window.sessionStorage.clear();
  mockLocationAssign.mockReset();
  vi.stubGlobal('location', { ...window.location, assign: mockLocationAssign, search: '' });
});

describe('ClerkSsoCallback', () => {
  it('returns a protected-route OAuth attempt to its original destination', async () => {
    rememberClerkSsoDestination('/history?range=30');
    render(
      <MemoryRouter initialEntries={['/sso-callback']}>
        <Routes>
          <Route path="/sso-callback" element={<ClerkSsoCallback />} />
          <Route path="/history" element={<p>history destination</p>} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'finish SSO' }));

    expect(await screen.findByText('history destination')).toBeVisible();
    expect(window.sessionStorage.length).toBe(0);
  });

  it('refuses to persist an external redirect target', async () => {
    rememberClerkSsoDestination('https://attacker.example/steal');
    render(
      <MemoryRouter initialEntries={['/sso-callback']}>
        <Routes>
          <Route path="/sso-callback" element={<ClerkSsoCallback />} />
          <Route path="/workout" element={<p>safe fallback</p>} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'finish SSO' }));

    expect(await screen.findByText('safe fallback')).toBeVisible();
  });

  it('hands an allowed callback URL destination back to Mission Control', () => {
    vi.stubGlobal('location', {
      ...window.location,
      assign: mockLocationAssign,
      search: ''
    });
    render(
      <MemoryRouter initialEntries={['/sso-callback?destination=https%3A%2F%2Fmission-control.sindustries.co.nz%2F']}>
        <Routes>
          <Route path="/sso-callback" element={<ClerkSsoCallback />} />
        </Routes>
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: 'finish SSO' }));

    expect(mockLocationAssign).toHaveBeenCalledWith('https://mission-control.sindustries.co.nz/');
  });

  it('keeps the destination captured at mount even if Clerk strips the URL before navigateToApp fires (production report, 2026-12-12 08:35 NZDT)', () => {
    // HandleSSOCallback calls navigateToApp asynchronously, after Clerk's
    // own OAuth completion work on this page \u2014 which can itself mutate
    // the browser location first. Reading location.search live inside
    // navigateToApp (instead of freezing it at mount) would see the
    // already-stripped, query-less location by the time it runs: the
    // exact failure shape Tom kept reproducing even after #1193/#1194/#1195
    // all deployed.
    render(
      <MemoryRouter initialEntries={['/sso-callback?destination=https%3A%2F%2Fmission-control.sindustries.co.nz%2F']}>
        <Routes>
          <Route path="/sso-callback" element={<CallbackWithMutationTrigger />} />
        </Routes>
      </MemoryRouter>
    );

    // Clerk mutates the location before calling navigateToApp.
    fireEvent.click(screen.getByRole('button', { name: 'simulate Clerk stripping its query params' }));

    fireEvent.click(screen.getByRole('button', { name: 'finish SSO' }));

    expect(mockLocationAssign).toHaveBeenCalledWith('https://mission-control.sindustries.co.nz/');
  });
});

it('redirects an already-active session without waiting for an SDK attempt', () => {
  authState.session = { status: 'active' };
  render(<MemoryRouter initialEntries={['/sso-callback?destination=https%3A%2F%2Fmission-control.sindustries.co.nz%2F']}><ClerkSsoCallback /></MemoryRouter>);
  expect(mockLocationAssign).toHaveBeenCalledWith('https://mission-control.sindustries.co.nz/');
  expect(screen.queryByRole('button', { name: 'finish SSO' })).toBeNull();
});
it('does not redirect a pending session past its requirements', () => {
  authState.session = { status: 'pending' };
  render(<MemoryRouter initialEntries={['/sso-callback?destination=https%3A%2F%2Fmission-control.sindustries.co.nz%2F']}><ClerkSsoCallback /></MemoryRouter>);
  expect(mockLocationAssign).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toBeVisible();
});
