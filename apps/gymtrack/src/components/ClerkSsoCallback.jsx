import { HandleSSOCallback } from '@clerk/react';
import { useLocation, useNavigate } from 'react-router-dom';
import { consumeClerkSsoDestination } from '../lib/clerkSsoDestination.js';

export default function ClerkSsoCallback() {
  const navigate = useNavigate();
  const location = useLocation();

  return (
    <HandleSSOCallback
      navigateToApp={({ decorateUrl }) => {
        const destination = consumeClerkSsoDestination(location.search);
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
    />
  );
}
