import { useEffect, useState } from 'react';
import { HandleSSOCallback, useSession } from '@clerk/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { consumeClerkSsoDestination } from '../lib/clerkSsoDestination.js';

export default function ClerkSsoCallback() {
  const navigate = useNavigate();
  const { isLoaded, session } = useSession();
  const location = useLocation();
  // Captured ONCE at mount, not re-read inside navigateToApp.
  //
  // HandleSSOCallback invokes navigateToApp asynchronously, after Clerk
  // finishes its own OAuth completion work on this page. That work can
  // itself mutate the browser location (e.g. stripping its own handshake
  // query params with a client-side history update) before navigateToApp
  // fires. useLocation() is a live hook: reading location.search inside
  // the navigateToApp callback picks up whatever the LATEST render saw,
  // which can already be the post-mutation, query-stripped location --
  // exactly the failure mode already fixed once for LoginScreen's
  // externalTarget (task ddd2f57d). consumeClerkSsoDestination() also
  // clears its own storage/state as a side effect, so it must only run
  // once; the lazy initializer guarantees that regardless of how many
  // times this component re-renders before navigateToApp is called.
  const [destination] = useState(() => consumeClerkSsoDestination(location.search));

  // A normal SSO completion can activate the session before this route
  // mounts. HandleSSOCallback only handles pending attempts, so it otherwise
  // renders nothing and never invokes navigateToApp in this state.
  const active = isLoaded && session?.status === 'active';
  useEffect(() => {
    if (!active) return;
    if (/^https?:\/\//i.test(destination)) window.location.assign(destination);
    else navigate(destination, { replace: true });
  }, [active, destination, navigate]);

  return (
    <>
    <p role="status">Completing sign-in…</p>
    {!active && <HandleSSOCallback
      navigateToApp={({ decorateUrl }) => {
        // Clerk's decorateUrl helper is for destinations on this app's
        // origin. Do not pass the cross-app target through it: doing so can
        // turn Mission Control back into GymTrack's local /workout route.
        if (/^https?:\/\//i.test(destination)) {
          window.location.assign(destination);
          return;
        }
        navigate(decorateUrl(destination), { replace: true });
      }}
      navigateToSignIn={() => navigate('/login', { replace: true })}
      navigateToSignUp={() => navigate('/signup', { replace: true })}
    />}
    </>
  );
}
