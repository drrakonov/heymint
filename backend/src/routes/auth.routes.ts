import { completeGoogleLogin, exchangeGoogleCode, oauthChallengeValid } from "../controllers/oauth.controller";
import express from "express";
import {
  login,
  refresh,
  logout,
  signup,
  setupOtp,
} from "../controllers/auth.controller";
import asyncHandler from 'express-async-handler'
import { validateLoginAuth, validateSendOtp, validateSignupAuth } from "../middlewares/auth.middleware";
import passport from "passport";
import limiter, { otpSendLimiter, otpSignupLimiter } from "../middlewares/ratelimiter.middleware";


const router = express.Router();
const frontendUrl = (process.env.CORS_ORIGIN || "http://localhost:5173").replace(/\/$/, "");

// CORS alone does not prevent cross-site cookie-authenticated mutations.
// Require Origin (or Referer when Origin is omitted) to match the trusted frontend origin.
export function createRequireTrustedOrigin(trustedOrigin: string): express.RequestHandler {
  const normalizedTrustedOrigin = trustedOrigin.replace(/\/$/, "");

  return (req, res, next) => {
    const origin = req.get("origin");
    if (origin) {
      if (origin !== normalizedTrustedOrigin) {
        res.status(403).json({ message: "Untrusted request origin" });
        return;
      }
      next();
      return;
    }

    const referer = req.get("referer");
    if (referer) {
      try {
        if (new URL(referer).origin === normalizedTrustedOrigin) {
          next();
          return;
        }
      } catch {
        // Malformed referer falls through to 403.
      }
    }

    res.status(403).json({ message: "Untrusted request origin" });
  };
}

const requireTrustedOrigin = createRequireTrustedOrigin(frontendUrl);

router.post("/signup", otpSignupLimiter, validateSignupAuth, asyncHandler(signup));
router.post("/send-otp", otpSendLimiter, validateSendOtp, asyncHandler(setupOtp));
router.post("/login", validateLoginAuth, asyncHandler(login));
router.post("/refresh", requireTrustedOrigin, limiter, asyncHandler(refresh));
router.post("/logout", requireTrustedOrigin, asyncHandler(logout));



router.get('/google', (req, res, next) => {
  const challenge = req.query.challenge;
  if (!oauthChallengeValid(challenge)) {
    res.redirect(`${frontendUrl}/auth/login?error=google`);
    return;
  }
  passport.authenticate('google', { scope: ['profile', 'email'], state: challenge })(req, res, next);
});
router.get('/google/callback',
  passport.authenticate('google', { session: false, failureRedirect: `${frontendUrl}/auth/login?error=google` }),
  asyncHandler(completeGoogleLogin)
);
router.post('/google/exchange', requireTrustedOrigin, limiter, asyncHandler(exchangeGoogleCode));

export default router;
