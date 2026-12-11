import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('@clerk/react', () => ({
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

beforeEach(() => {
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
});
