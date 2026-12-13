import { describe, it, expect, vi } from 'vitest';
import { createSupabaseRepo } from '../src/repo.js';
function setup(error = null) {
  const limit = vi.fn().mockResolvedValue({ data: [], error });
  const select = vi.fn(() => ({ limit }));
  const from = vi.fn(() => ({ select }));
  const userClientFactory = vi.fn(() => ({ from }));
  const getUser = vi.fn(() => { throw new Error('Supabase Auth must not verify Clerk sessions'); });
  return { repo: createSupabaseRepo({ client: { auth: { getUser } }, userClientFactory }), userClientFactory, getUser, from };
}
describe('Clerk session verification', () => {
  it('uses caller-scoped PostgREST JWT verification, not Supabase Auth', async () => {
    const s = setup();
    await expect(s.repo.verifySupabaseUserAccessToken('clerk.jwt.token')).resolves.toEqual({ authenticated: true });
    expect(s.userClientFactory).toHaveBeenCalledWith('clerk.jwt.token');
    expect(s.from).toHaveBeenCalledWith('profiles');
    expect(s.getUser).not.toHaveBeenCalled();
  });
  it.each(['PGRST301', 'PGRST302', 'PGRST303'])('rejects authentication error %s', async code => {
    await expect(setup({ code }).repo.verifySupabaseUserAccessToken('bad')).resolves.toBeNull();
  });
  it('does not disguise database outages as invalid sessions', async () => {
    const error = { code: '08006', message: 'connection lost' };
    await expect(setup(error).repo.verifySupabaseUserAccessToken('token')).rejects.toEqual(error);
  });
});
