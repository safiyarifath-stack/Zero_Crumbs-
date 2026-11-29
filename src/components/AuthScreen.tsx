import React, { useEffect, useRef, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  Leaf,
  Loader2,
  Mail,
  MailCheck,
  RefreshCw,
} from 'lucide-react';
import { auth } from '../firebase';
import { ensureUserProfile, getEmailOtpVerifiedStatus } from '../services/firestoreService';
import { clearGmailAccessToken } from '../services/gmailService';
import { HERO_PANTRY_IMAGE } from '../types';
import { FoodImage } from './FoodImage';

interface AuthScreenProps {
  unverifiedUser: User | null;
  onVerifiedRefresh: () => Promise<boolean>;
}

type AuthMode = 'login' | 'signup' | 'reset';

export interface PendingSignupMeta {
  fullName?: string;
  username?: string;
  emailOtpVerified?: boolean;
  otpProofToken?: string;
}

const USERNAME_HINT_KEY = 'zc_username_email_hints';
const PENDING_EMAIL_META_PREFIX = 'zc_pending_signup_meta_email_';

function normalizeEmailKey(email: string): string {
  return email.trim().toLowerCase();
}

function saveUsernameHint(username: string, email: string) {
  try {
    const cleanUser = username.trim().toLowerCase();
    const cleanEmail = email.trim();
    if (!cleanUser || !cleanEmail.includes('@')) return;
    const raw = window.localStorage.getItem(USERNAME_HINT_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    map[cleanUser] = cleanEmail;
    window.localStorage.setItem(USERNAME_HINT_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage errors
  }
}

function lookupUsernameHint(username: string): string | null {
  try {
    const raw = window.localStorage.getItem(USERNAME_HINT_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, string>;
    return map[username.trim().toLowerCase()] || null;
  } catch {
    return null;
  }
}

export function savePendingSignupMetaByEmail(email: string, meta: PendingSignupMeta) {
  try {
    const clean = normalizeEmailKey(email);
    if (!clean) return;
    window.sessionStorage.setItem(`${PENDING_EMAIL_META_PREFIX}${clean}`, JSON.stringify(meta));
  } catch {
    // Ignore storage errors
  }
}

export function peekPendingSignupMetaByEmail(
  email: string | null | undefined
): PendingSignupMeta | undefined {
  try {
    if (!email) return undefined;
    const key = `${PENDING_EMAIL_META_PREFIX}${normalizeEmailKey(email)}`;
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return undefined;
    return JSON.parse(raw) as PendingSignupMeta;
  } catch {
    return undefined;
  }
}

export function consumePendingSignupMetaByEmail(
  email: string | null | undefined
): PendingSignupMeta | undefined {
  try {
    if (!email) return undefined;
    const key = `${PENDING_EMAIL_META_PREFIX}${normalizeEmailKey(email)}`;
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return undefined;
    window.sessionStorage.removeItem(key);
    return JSON.parse(raw) as PendingSignupMeta;
  } catch {
    return undefined;
  }
}

function evaluatePasswordStrength(pw: string): {
  hasMinLength: boolean;
  hasLetter: boolean;
  hasNumber: boolean;
  score: number;
  label: 'Too Short' | 'Weak' | 'Fair' | 'Strong';
} {
  const hasMinLength = pw.length >= 8;
  const hasLetter = /[A-Za-z]/.test(pw);
  const hasNumber = /\d/.test(pw);
  const hasSpecial = /[^A-Za-z0-9]/.test(pw);

  let score = 0;
  if (hasMinLength) score += 1;
  if (hasLetter) score += 1;
  if (hasNumber) score += 1;
  if (pw.length >= 12 || hasSpecial) score += 1;

  if (!pw) {
    return { hasMinLength, hasLetter, hasNumber, score: 0, label: 'Too Short' };
  }
  if (!hasMinLength) {
    return { hasMinLength, hasLetter, hasNumber, score: 1, label: 'Too Short' };
  }
  if (score <= 2) {
    return { hasMinLength, hasLetter, hasNumber, score: 2, label: 'Weak' };
  }
  if (score === 3) {
    return { hasMinLength, hasLetter, hasNumber, score: 3, label: 'Fair' };
  }
  return { hasMinLength, hasLetter, hasNumber, score: 4, label: 'Strong' };
}

export function AuthScreen({ unverifiedUser, onVerifiedRefresh }: AuthScreenProps) {
  const [mode, setMode] = useState<AuthMode>('login');

  const [identifier, setIdentifier] = useState('');
  const [fullName, setFullName] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [loading, setLoading] = useState(false);
  const [checkingVerification, setCheckingVerification] = useState(false);
  const [resendingVerification, setResendingVerification] = useState(false);
  const [resendSeconds, setResendSeconds] = useState(0);
  const [verificationEmailSent, setVerificationEmailSent] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [needsConsoleEmailSetup, setNeedsConsoleEmailSetup] = useState(false);

  const signupVerificationInFlightRef = useRef(false);
  const lastUnverifiedUidRef = useRef<string | null>(null);
  const lastFocusCheckAtRef = useRef(0);

  useEffect(() => {
    if (resendSeconds <= 0) return;
    const id = window.setTimeout(() => setResendSeconds((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearTimeout(id);
  }, [resendSeconds]);

  useEffect(() => {
    const nextUid = unverifiedUser?.uid ?? null;
    if (lastUnverifiedUidRef.current === nextUid) return;
    lastUnverifiedUidRef.current = nextUid;

    if (!nextUid) {
      setResendSeconds(0);
      setVerificationEmailSent(false);
      return;
    }

    // Preserve in-progress signup feedback when transitioning immediately after createUserWithEmailAndPassword
    if (!signupVerificationInFlightRef.current) {
      setErrorMsg('');
      setInfoMsg('');
      setResendSeconds(0);
      setVerificationEmailSent(false);
    }
  }, [unverifiedUser?.uid]);

  // Automatically re-check verification status when returning from email inbox tab
  useEffect(() => {
    if (!unverifiedUser) return;

    const tryAutoCheck = async () => {
      const now = Date.now();
      if (now - lastFocusCheckAtRef.current < 4000) return;
      lastFocusCheckAtRef.current = now;
      try {
        await onVerifiedRefresh();
      } catch {
        // Ignore silent focus check errors
      }
    };

    const handleFocus = () => {
      void tryAutoCheck();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void tryAutoCheck();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [unverifiedUser, onVerifiedRefresh]);

  function resetNotices() {
    setErrorMsg('');
    setInfoMsg('');
    setNeedsConsoleEmailSetup(false);
  }

  function mapAuthError(err: unknown): string {
    const code = (err as { code?: string })?.code || '';
    const message = err instanceof Error ? err.message : 'Authentication failed.';

    if (code === 'auth/operation-not-allowed') {
      setNeedsConsoleEmailSetup(true);
      return 'Email/Password sign-in is not enabled in Firebase Authentication yet. Enable it in Firebase Console → Authentication → Sign-in method.';
    }
    if (code === 'auth/too-many-requests') {
      return 'Too many attempts in a short time. Please wait a few minutes before trying again.';
    }
    if (
      code === 'auth/invalid-credential' ||
      code === 'auth/wrong-password' ||
      code === 'auth/invalid-login-credentials'
    ) {
      return 'Incorrect email or password. Please check your credentials and try again.';
    }
    if (code === 'auth/user-not-found') {
      return 'No account found with that email address.';
    }
    if (code === 'auth/email-already-in-use') {
      return 'An account with this email already exists. Please sign in with your password instead.';
    }
    if (code === 'auth/weak-password') {
      return 'Please choose a stronger password (at least 8 characters with letters and numbers).';
    }
    if (code === 'auth/popup-blocked') {
      return 'Sign-in popup was blocked by your browser. Please allow popups for this site and try again, or use Email & Password above.';
    }
    if (code === 'auth/cancelled-popup-request' || code === 'auth/popup-closed-by-user') {
      return 'Google sign-in popup was closed before finishing.';
    }
    if (code === 'auth/account-exists-with-different-credential') {
      return 'An account already exists with this email using a different sign-in method. Please sign in with your email and password.';
    }
    if (code === 'auth/unauthorized-domain') {
      return 'Google Sign-In is not authorized for this domain in Firebase Console yet. Add this domain under Firebase Console → Authentication → Settings → Authorized domains, or sign in with Email & Password.';
    }
    if (code === 'auth/network-request-failed') {
      return 'Network error while contacting Firebase Authentication. Please check your internet connection and try again.';
    }
    if (code === 'auth/invalid-email') {
      return 'Please enter a valid email address.';
    }
    if (code === 'auth/user-disabled') {
      return 'This account has been disabled. Please contact support for assistance.';
    }
    if (code === 'auth/internal-error' || message.toLowerCase().includes('oauth')) {
      return 'Google Sign-In could not be completed. If this project is in Google Cloud OAuth Testing mode, only approved Google test users can use Google Sign-In until published—you can register and sign in anytime using Email & Password.';
    }
    return message;
  }

  async function handleGoogleSignIn() {
    resetNotices();
    setLoading(true);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, provider);
      await ensureUserProfile(cred.user);
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  }

  async function handleEmailLogin(e: React.FormEvent) {
    e.preventDefault();
    resetNotices();

    const trimmed = identifier.trim();
    if (!trimmed) {
      setErrorMsg('Please enter your email address or saved username.');
      return;
    }

    let resolvedEmail = trimmed;
    if (!trimmed.includes('@')) {
      const hinted = lookupUsernameHint(trimmed);
      if (!hinted) {
        setErrorMsg(
          'Username lookup is not saved on this browser yet. Please enter your full email address to sign in.'
        );
        return;
      }
      resolvedEmail = hinted;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(resolvedEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }

    if (!password) {
      setErrorMsg('Please enter your password.');
      return;
    }

    setLoading(true);
    try {
      const cred = await signInWithEmailAndPassword(auth, resolvedEmail, password);
      const isVerified =
        cred.user.emailVerified || (await getEmailOtpVerifiedStatus(cred.user.uid));
      if (isVerified) {
        const profile = await ensureUserProfile(cred.user);
        saveUsernameHint(profile.username, resolvedEmail);
      }
      // If unverified, App.tsx automatically switches to the Email Verification screen.
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  }

  async function handleSignupSubmit(e: React.FormEvent) {
    e.preventDefault();
    resetNotices();

    const cleanFull = fullName.trim();
    const cleanUser = username.trim();
    const cleanEmail = email.trim();
    const strength = evaluatePasswordStrength(password);

    if (cleanFull.length < 2) {
      setErrorMsg('Please enter your full name (at least 2 characters).');
      return;
    }
    if (!/^[a-zA-Z0-9_.-]{2,40}$/.test(cleanUser)) {
      setErrorMsg(
        'Username must be 2–40 characters using letters, numbers, dots, underscores, or hyphens.'
      );
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      setErrorMsg('Please enter a valid email address.');
      return;
    }
    if (!strength.hasMinLength || !strength.hasLetter || !strength.hasNumber) {
      setErrorMsg(
        'Password must be at least 8 characters and include at least one letter and one number.'
      );
      return;
    }
    if (password !== confirmPassword) {
      setErrorMsg('Passwords do not match.');
      return;
    }

    setLoading(true);
    signupVerificationInFlightRef.current = true;
    saveUsernameHint(cleanUser, cleanEmail);
    savePendingSignupMetaByEmail(cleanEmail, {
      fullName: cleanFull,
      username: cleanUser,
    });

    try {
      const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
      await updateProfile(cred.user, { displayName: cleanFull }).catch(() => undefined);

      try {
        await sendEmailVerification(cred.user);
        setVerificationEmailSent(true);
        setResendSeconds(60);
        setInfoMsg(
          `Account created! A verification email has been sent to ${cleanEmail}. Open your inbox (check Spam/Junk too), click the verification link, and then tap "I've Verified My Email".`
        );
      } catch (verifyErr) {
        setVerificationEmailSent(false);
        setErrorMsg(
          `Your account was created, but Firebase could not send the verification email yet: ${mapAuthError(verifyErr)} Click "Resend Verification Email" below to try again.`
        );
      }
    } catch (firebaseErr) {
      consumePendingSignupMetaByEmail(cleanEmail);
      const mapped = mapAuthError(firebaseErr);
      const code = (firebaseErr as { code?: string })?.code;
      if (code === 'auth/email-already-in-use') {
        setMode('login');
        setIdentifier(cleanEmail);
      }
      setErrorMsg(mapped);
    } finally {
      signupVerificationInFlightRef.current = false;
      setLoading(false);
    }
  }

  async function handleResendFirebaseVerification() {
    if (!unverifiedUser || resendingVerification || resendSeconds > 0) return;
    resetNotices();
    setResendingVerification(true);
    try {
      await sendEmailVerification(unverifiedUser);
      setVerificationEmailSent(true);
      setResendSeconds(60);
      setInfoMsg(
        `A fresh verification email was sent to ${unverifiedUser.email}. Please check your inbox and spam folder, click the link, then tap "I've Verified My Email".`
      );
    } catch (err) {
      setVerificationEmailSent(false);
      setErrorMsg(`Could not send verification email: ${mapAuthError(err)}`);
    } finally {
      setResendingVerification(false);
    }
  }

  async function handleCheckVerificationStatus() {
    if (!unverifiedUser || checkingVerification) return;
    resetNotices();
    setCheckingVerification(true);
    try {
      const verified = await onVerifiedRefresh();
      if (!verified) {
        setErrorMsg(
          `Your email (${unverifiedUser.email}) is still Not Verified. Please click the verification link in your inbox (also check Spam/Promotions), then try checking again.`
        );
      }
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setCheckingVerification(false);
    }
  }

  async function handlePasswordReset(e: React.FormEvent) {
    e.preventDefault();
    resetNotices();
    const target = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      setErrorMsg('Please enter a valid email address associated with your account.');
      return;
    }
    setLoading(true);
    try {
      await sendPasswordResetEmail(auth, target);
      setInfoMsg(
        `Password reset email sent to ${target}. Open the link in your inbox (check spam/junk too) to set a new password.`
      );
    } catch (err) {
      setErrorMsg(mapAuthError(err));
    } finally {
      setLoading(false);
    }
  }

  async function handleSignOutUnverified() {
    resetNotices();
    clearGmailAccessToken();
    await signOut(auth);
  }

  const passwordStrength = evaluatePasswordStrength(password);

  if (unverifiedUser) {
    return (
      <div className="min-h-screen bg-[#FAF9F6] dark:bg-[#0F1713] flex items-center justify-center p-4 sm:p-6">
        <div className="max-w-md w-full bg-white dark:bg-[#17211C] border border-[#E5E7E2] dark:border-[#27362E] rounded-2xl p-6 sm:p-8 space-y-5 shadow-xs">
          <div className="flex items-start justify-between gap-3">
            <div className="w-12 h-12 rounded-xl bg-[#EEF3EC] dark:bg-[#1B3328] text-[#1B4332] dark:text-[#82C9A5] flex items-center justify-center shrink-0">
              <MailCheck className="w-6 h-6" />
            </div>

            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#FBF4E9] dark:bg-[#2C2418] border border-[#E7D4B5] dark:border-[#5D492B] text-xs font-semibold text-[#7A561E] dark:text-[#E8C58E]">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>Email Not Verified</span>
            </span>
          </div>

          <div>
            <h1 className="font-display text-2xl font-semibold text-[#1A2820] dark:text-[#EBF2ED] mb-2">
              Verify your email address
            </h1>
            <p className="text-sm text-[#4F5E55] dark:text-[#9CB0A4] leading-relaxed">
              To keep your household pantry and data private, verify{' '}
              <span className="font-medium text-[#1A2820] dark:text-[#EBF2ED] break-all">
                {unverifiedUser.email}
              </span>{' '}
              before opening your Zero Crumbs workspace.
            </p>
          </div>

          <div className="p-3.5 rounded-xl bg-[#FAF9F6] dark:bg-[#131C17] border border-[#E5E7E2] dark:border-[#24322B] text-xs text-[#4F5E55] dark:text-[#9CB0A4] space-y-1">
            <p className="font-medium text-[#1A2820] dark:text-[#EBF2ED]">
              Verification Status:{' '}
              <span className="text-[#9E2F2F] dark:text-[#F5B0A6]">Not Verified</span>
              {verificationEmailSent && (
                <span className="text-[#1B4332] dark:text-[#82C9A5]">
                  {' '}
                  · Verification email sent
                </span>
              )}
            </p>
            <p>
              Open the Firebase verification email sent to your inbox (and Spam/Promotions), click
              the verification link, then confirm below.
            </p>
          </div>

          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-[#FDF2EC] dark:bg-[#331B1B] border border-[#F0CFC4] dark:border-[#6B3232] text-sm text-[#9E2F2F] dark:text-[#FCA5A5]">
              {errorMsg}
            </div>
          )}

          {infoMsg && (
            <div className="p-3.5 rounded-xl bg-[#EEF3EC] dark:bg-[#1B3328] border border-[#CFE0D2] dark:border-[#2E4D3E] text-sm text-[#1B4332] dark:text-[#82C9A5] flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{infoMsg}</span>
            </div>
          )}

          <div className="space-y-3">
            <button
              type="button"
              disabled={checkingVerification || resendingVerification}
              onClick={() => void handleCheckVerificationStatus()}
              className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-[#1B4332] dark:bg-[#2D6A4F] text-white text-sm font-medium hover:bg-[#143325] dark:hover:bg-[#245740] transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
            >
              {checkingVerification ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <RefreshCw className="w-4 h-4" />
              )}
              <span>
                {checkingVerification
                  ? 'Checking Verification Status...'
                  : "I've Verified My Email — Continue"}
              </span>
            </button>

            <button
              type="button"
              disabled={resendingVerification || checkingVerification || resendSeconds > 0}
              onClick={() => void handleResendFirebaseVerification()}
              className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-white dark:bg-[#0F1713] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm font-medium text-[#1A2820] dark:text-[#EBF2ED] hover:bg-[#F4F5F2] dark:hover:bg-[#1F2D25] transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {resendingVerification ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Mail className="w-4 h-4" />
              )}
              <span>
                {resendingVerification
                  ? 'Sending Verification Email...'
                  : resendSeconds > 0
                    ? `Resend Verification Email (${resendSeconds}s)`
                    : 'Resend Verification Email'}
              </span>
            </button>

            <button
              type="button"
              disabled={checkingVerification || resendingVerification}
              onClick={() => void handleSignOutUnverified()}
              className="w-full min-h-[42px] py-2 text-sm text-[#5A6A60] dark:text-[#9CB0A4] hover:text-[#1A2820] dark:hover:text-[#EBF2ED] transition-colors cursor-pointer"
            >
              Sign out and use another account
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#FAF9F6] dark:bg-[#0F1713] grid grid-cols-1 lg:grid-cols-12">
      {/* Left Brand & Editorial Showcase */}
      <div className="lg:col-span-6 bg-[#1B3B2B] text-white p-6 sm:p-8 lg:p-14 flex flex-col justify-between relative overflow-hidden">
        <div className="relative z-10">
          <div className="flex items-center gap-3 mb-6 lg:mb-10">
            <div className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center">
              <Leaf className="w-5 h-5 text-[#DCEAD8]" />
            </div>
            <span className="font-display text-xl font-semibold tracking-tight">Zero Crumbs</span>
          </div>

          <h1 className="font-display text-2xl sm:text-3xl lg:text-4xl font-semibold leading-tight text-balance max-w-lg mb-3 lg:mb-4">
            Save Food. Reduce Waste. Share Goodness.
          </h1>
          <p className="text-sm lg:text-base text-[#D3E0D7] max-w-md leading-relaxed mb-6 lg:mb-8">
            Track what sits in your fridge, freezer, and pantry, act before expiry dates pass,
            manage exact remaining quantities, and share safe surplus food with local charities.
          </p>
        </div>

        <div className="hidden sm:block relative z-10 rounded-2xl overflow-hidden border border-white/15 aspect-video mb-8 bg-[#142D20]">
          <FoodImage
            src={HERO_PANTRY_IMAGE}
            alt="Zero Crumbs organized kitchen pantry with fresh produce and glass jars"
            className="w-full h-full object-cover"
          />
        </div>

        <div className="hidden sm:grid relative z-10 grid-cols-3 gap-6 pt-6 border-t border-white/15 text-xs text-[#CBE0D2]">
          <div>
            <p className="font-medium text-white mb-1">Smart Expiry</p>
            <p>Automatic alerts before food spoils</p>
          </div>
          <div>
            <p className="font-medium text-white mb-1">Zero Crumbs AI</p>
            <p>Actionable assistant & recipe helper</p>
          </div>
          <div>
            <p className="font-medium text-white mb-1">Charity Sharing</p>
            <p>Safe surplus donations to neighbors</p>
          </div>
        </div>
      </div>

      {/* Right Authentication Panel */}
      <div className="lg:col-span-6 flex items-center justify-center p-5 sm:p-10 lg:p-14">
        <div className="w-full max-w-md">
          <div className="mb-6">
            <h2 className="font-display text-2xl font-semibold text-[#1A2820] dark:text-[#EBF2ED] mb-1">
              {mode === 'login' && 'Welcome back to Zero Crumbs'}
              {mode === 'signup' && 'Create your Zero Crumbs account'}
              {mode === 'reset' && 'Reset your password'}
            </h2>
            <p className="text-sm text-[#5A6A60] dark:text-[#9CB0A4]">
              {mode === 'login' &&
                'Sign in with your email and password to open your private pantry workspace.'}
              {mode === 'signup' &&
                'Register with any valid email address and verify via link to get started.'}
              {mode === 'reset' &&
                'Enter your registered email address and we will send a password reset link.'}
            </p>
          </div>

          {mode !== 'reset' && (
            <div className="grid grid-cols-2 gap-1 p-1 bg-[#EFEFE9] dark:bg-[#121B16] rounded-xl mb-5">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  resetNotices();
                }}
                className={`min-h-[42px] py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer ${
                  mode === 'login'
                    ? 'bg-white dark:bg-[#21352B] text-[#1A2820] dark:text-[#EBF2ED] shadow-xs'
                    : 'text-[#5A6A60] dark:text-[#9CB0A4] hover:text-[#1A2820] dark:hover:text-[#EBF2ED]'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('signup');
                  resetNotices();
                }}
                className={`min-h-[42px] py-2 text-sm font-medium rounded-lg transition-colors cursor-pointer ${
                  mode === 'signup'
                    ? 'bg-white dark:bg-[#21352B] text-[#1A2820] dark:text-[#EBF2ED] shadow-xs'
                    : 'text-[#5A6A60] dark:text-[#9CB0A4] hover:text-[#1A2820] dark:hover:text-[#EBF2ED]'
                }`}
              >
                Create Account
              </button>
            </div>
          )}

          {errorMsg && (
            <div className="mb-5 p-3.5 rounded-xl bg-[#FDF2EC] dark:bg-[#331B1B] border border-[#EBC6BA] dark:border-[#6B3232] text-sm text-[#9E2F2F] dark:text-[#FCA5A5]">
              {errorMsg}
            </div>
          )}

          {infoMsg && (
            <div className="mb-5 p-3.5 rounded-xl bg-[#EEF3EC] dark:bg-[#1B3328] border border-[#C7DBC9] dark:border-[#2E4D3E] text-sm text-[#1B4332] dark:text-[#82C9A5] flex items-start gap-2.5">
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{infoMsg}</span>
            </div>
          )}

          {needsConsoleEmailSetup && (
            <div className="mb-5 p-4 rounded-xl bg-[#FBF4E9] dark:bg-[#2C2214] border border-[#E7D4B5] dark:border-[#5C4421] text-xs text-[#614721] dark:text-[#FCD34D] space-y-1.5">
              <p className="font-semibold">How to enable Email/Password Sign-In:</p>
              <p>
                1. Open your Firebase Console → <strong>Authentication</strong> →{' '}
                <strong>Sign-in method</strong>.
              </p>
              <p>
                2. Click <strong>Email/Password</strong>, toggle <strong>Enable</strong>, and save.
              </p>
            </div>
          )}

          {/* LOGIN: EMAIL + PASSWORD */}
          {mode === 'login' && (
            <form onSubmit={handleEmailLogin} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1.5">
                  Email Address
                </label>
                <input
                  type="text"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE]">
                    Password
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('reset');
                      if (identifier.includes('@') && !email) {
                        setEmail(identifier.trim());
                      }
                      resetNotices();
                    }}
                    className="text-xs font-medium text-[#355E4B] dark:text-[#82C9A5] hover:underline cursor-pointer"
                  >
                    Forgot password?
                  </button>
                </div>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter your password"
                    autoComplete="current-password"
                    className="w-full min-h-[44px] px-3.5 py-2.5 pr-11 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-2 text-[#6B7A70] dark:text-[#90A498] hover:text-[#1A2820] dark:hover:text-[#EBF2ED] cursor-pointer"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-[#1B4332] dark:bg-[#2D6A4F] text-white text-sm font-medium hover:bg-[#143325] dark:hover:bg-[#245740] transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                {loading ? 'Signing in...' : 'Sign In'}
                {!loading && <ArrowRight className="w-4 h-4" />}
              </button>
            </form>
          )}

          {/* CREATE ACCOUNT: PUBLIC FIREBASE EMAIL & PASSWORD REGISTRATION */}
          {mode === 'signup' && (
            <form onSubmit={handleSignupSubmit} className="space-y-3.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1">
                    Full Name *
                  </label>
                  <input
                    type="text"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Maya Lin"
                    autoComplete="name"
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1">
                    Username *
                  </label>
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="mayalin"
                    autoComplete="username"
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1">
                  Email Address *
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="maya@example.com"
                  autoComplete="email"
                  className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1">
                    Password *
                  </label>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Min. 8 chars (A-Z + 0-9)"
                    autoComplete="new-password"
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1">
                    Confirm Password *
                  </label>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat password"
                    autoComplete="new-password"
                    className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                  />
                </div>
              </div>

              {password.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-[#5A6A60] dark:text-[#9CB0A4]">
                      Use at least 8 characters with letters and numbers
                    </span>
                    <span
                      className={`font-medium ${
                        passwordStrength.label === 'Strong' || passwordStrength.label === 'Fair'
                          ? 'text-[#1B4332] dark:text-[#82C9A5]'
                          : 'text-[#9E2F2F] dark:text-[#FCA5A5]'
                      }`}
                    >
                      {passwordStrength.label}
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1 h-1.5">
                    {[1, 2, 3, 4].map((step) => (
                      <div
                        key={step}
                        className={`rounded-full transition-colors ${
                          passwordStrength.score >= step
                            ? passwordStrength.score >= 3
                              ? 'bg-[#2D6A4F] dark:bg-[#52B788]'
                              : 'bg-[#D97706]'
                            : 'bg-[#E5E7E2] dark:bg-[#27362E]'
                        }`}
                      />
                    ))}
                  </div>
                </div>
              )}

              <label className="inline-flex items-center gap-2 text-xs text-[#5A6A60] dark:text-[#9CB0A4] cursor-pointer min-h-[32px]">
                <input
                  type="checkbox"
                  checked={showPassword}
                  onChange={(e) => setShowPassword(e.target.checked)}
                  className="rounded border-[#DCE0D8] dark:border-[#2B3B32] text-[#1B4332]"
                />
                Show passwords
              </label>

              <button
                type="submit"
                disabled={loading}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-[#1B4332] dark:bg-[#2D6A4F] text-white text-sm font-medium hover:bg-[#143325] dark:hover:bg-[#245740] transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                {loading ? 'Creating Account...' : 'Create Account'}
                {!loading && <ArrowRight className="w-4 h-4" />}
              </button>
            </form>
          )}

          {/* PASSWORD RESET */}
          {mode === 'reset' && (
            <form onSubmit={handlePasswordReset} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-[#34443A] dark:text-[#B8C7BE] mb-1.5">
                  Account Email Address
                </label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.com"
                  autoComplete="email"
                  className="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm text-[#1A2820] dark:text-[#EBF2ED] focus:outline-none focus:border-[#1B4332] dark:focus:border-[#52B788]"
                />
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-[#1B4332] dark:bg-[#2D6A4F] text-white text-sm font-medium hover:bg-[#143325] dark:hover:bg-[#245740] transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                {loading ? 'Sending reset link...' : 'Send Password Reset Email'}
              </button>

              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  resetNotices();
                }}
                className="w-full min-h-[40px] py-2 text-sm text-[#5A6A60] dark:text-[#9CB0A4] hover:text-[#1A2820] dark:hover:text-[#EBF2ED] transition-colors cursor-pointer"
              >
                Back to Sign In
              </button>
            </form>
          )}

          {/* GOOGLE SIGN-IN OPTION */}
          {mode !== 'reset' && (
            <>
              <div className="flex items-center gap-3 my-6">
                <div className="h-px flex-1 bg-[#E5E7E2] dark:bg-[#27362E]" />
                <span className="text-xs text-[#6B7A70] dark:text-[#869B8F]">
                  or continue with Google
                </span>
                <div className="h-px flex-1 bg-[#E5E7E2] dark:bg-[#27362E]" />
              </div>

              <button
                type="button"
                disabled={loading}
                onClick={() => void handleGoogleSignIn()}
                className="w-full min-h-[44px] py-2.5 px-4 rounded-xl bg-white dark:bg-[#17211C] border border-[#DCE0D8] dark:border-[#2B3B32] text-sm font-medium text-[#1A2820] dark:text-[#EBF2ED] hover:bg-[#F4F5F2] dark:hover:bg-[#1F2D25] transition-colors flex items-center justify-center gap-2.5 cursor-pointer disabled:opacity-60"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#4285F4"
                    d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
                  />
                  <path
                    fill="#EA4335"
                    d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
                  />
                </svg>
                Continue with Google
              </button>
            </>
          )}

          <p className="mt-7 text-center text-xs text-[#6B7A70] dark:text-[#869B8F]">
            Zero Crumbs — Private, cloud-synced household food management.
          </p>
        </div>
      </div>
    </div>
  );
}
