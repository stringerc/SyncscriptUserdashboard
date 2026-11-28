import { createContext, useContext, useState, ReactNode, useEffect } from 'react';
import { useAuth } from '../contexts/AuthContext';

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  avatar: string;
  status: UserStatus;
  level: number;
  xp: number;
  dailyStreak: number;
  // Energy readiness override (0-100) - if null, calculate from circadian rhythm
  energyReadinessOverride: number | null;
  // Optional free-text status shown when status is 'custom' (or overrides label)
  customStatus?: string;
  bio?: string;
  timezone?: string;
  workingHours?: { start: string; end: string };
  customStatusEmoji?: string;
}

interface UserProfileContextType {
  profile: UserProfile;
  updateProfile: (updates: Partial<UserProfile>) => void;
  setEnergyReadiness: (readiness: number | null) => void;
  setStatus: (status: UserStatus, customText?: string, customEmoji?: string) => void;
}

const UserProfileContext = createContext<UserProfileContextType | undefined>(undefined);
const USER_PROFILE_STORAGE_KEY = 'userProfile';
const PROFILE_MIGRATION_FLAG_KEY = 'syncscript_profile_seed_migration_v1';

const DEFAULT_PROFILE: UserProfile = {
  id: 'user_001',
  name: 'Jordan Smith',
  email: 'jordan.smith@syncscript.com',
  avatar: '',
  status: 'online',
  level: 1,
  xp: 0,
  dailyStreak: 0,
  energyReadinessOverride: 0, // Start at 0% (RED) for new users
};

function isPlaceholderDisplayName(name: string | undefined | null): boolean {
  if (name == null) return true;
  const t = name.trim();
  if (!t) return true;
  return /^user$/i.test(t);
}

function defaultNameFromEmail(email: string | undefined | null): string {
  if (!email) return 'User';
  const local = email.split('@')[0] || '';
  if (!local.trim()) return 'User';
  return local
    .replace(/[._]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
    .join(' ');
}

function migrateLegacySeedProfile(storedProfile: Partial<UserProfile>): UserProfile {
  const merged: UserProfile = { ...DEFAULT_PROFILE, ...storedProfile };
  const alreadyMigrated = localStorage.getItem(PROFILE_MIGRATION_FLAG_KEY) === 'true';
  if (alreadyMigrated) return merged;

  const isLegacySeedProfile =
    merged.id === 'user_001' &&
    merged.email === 'jordan.smith@syncscript.com' &&
    merged.name === 'Jordan Smith' &&
    merged.level === 24 &&
    merged.dailyStreak === 12 &&
    merged.xp === 3450;

  if (!isLegacySeedProfile) {
    localStorage.setItem(PROFILE_MIGRATION_FLAG_KEY, 'true');
    return merged;
  }

  const resetProfile: UserProfile = {
    ...merged,
    level: 1,
    xp: 0,
    dailyStreak: 0,
  };

  localStorage.setItem(PROFILE_MIGRATION_FLAG_KEY, 'true');
  localStorage.setItem(USER_PROFILE_STORAGE_KEY, JSON.stringify(resetProfile));
  return resetProfile;
}

export function UserProfileProvider({ children }: { children: ReactNode }) {
  const { user: authUser, loading: authLoading } = useAuth();

  const [profile, setProfile] = useState<UserProfile>(() => {
    // Try to load from localStorage
    const stored = localStorage.getItem(USER_PROFILE_STORAGE_KEY);
    if (stored) {
      try {
        return migrateLegacySeedProfile(JSON.parse(stored));
      } catch {
        return DEFAULT_PROFILE;
      }
    }
    localStorage.setItem(PROFILE_MIGRATION_FLAG_KEY, 'true');
    return DEFAULT_PROFILE;
  });

  // Save to localStorage whenever profile changes
  useEffect(() => {
    localStorage.setItem(USER_PROFILE_STORAGE_KEY, JSON.stringify(profile));
  }, [profile]);

  // Keep dashboard Settings + AI surfaces aligned with Supabase session / Edge profile.
  // Without this, local `userProfile` can stay on the demo seed after email/password login.
  useEffect(() => {
    if (authLoading || !authUser?.id) return;

    setProfile((prev) => {
      const sameAccount = prev.id === authUser.id;
      // Do not keep demo `DEFAULT_PROFILE` name/avatar when switching to a new account — the spread
      // was leaving "Jordan Smith" + Unsplash in `base` and `(auth).name || base.name` then showed the wrong person.
      const base: UserProfile = sameAccount
        ? prev
        : {
            ...DEFAULT_PROFILE,
            name: '',
            email: '',
            avatar: '',
            id: authUser.id,
            energyReadinessOverride: prev.energyReadinessOverride,
          };

      const authName = (authUser.name || '').trim();
      const nameFromAuth = authName && !isPlaceholderDisplayName(authName) ? authName : '';
      const name = nameFromAuth
        || (sameAccount && base.name && !isPlaceholderDisplayName(base.name) ? base.name : '')
        || (!isPlaceholderDisplayName(defaultNameFromEmail(authUser.email)) ? defaultNameFromEmail(authUser.email) : '')
        || 'User';

      const email = (authUser.email || '').trim() || base.email;
      const authAvatar = (authUser.photoUrl || '').trim();
      const avatar = authAvatar || (sameAccount && base.avatar ? base.avatar : '') || '';

      if (
        sameAccount &&
        base.id === authUser.id &&
        base.name === name &&
        base.email === email &&
        base.avatar === avatar
      ) {
        return prev;
      }

      return {
        ...base,
        id: authUser.id,
        name,
        email,
        avatar,
      };
    });
  }, [authLoading, authUser?.id, authUser?.name, authUser?.email, authUser?.photoUrl]);

  const updateProfile = (updates: Partial<UserProfile>) => {
    setProfile(prev => ({ ...prev, ...updates }));
  };

  const setEnergyReadiness = (readiness: number | null) => {
    setProfile(prev => ({ ...prev, energyReadinessOverride: readiness }));
  };

  const setStatus = (status: UserStatus, customText?: string, customEmoji?: string) => {
    setProfile(prev => ({
      ...prev,
      status,
      customStatus: status === 'custom' ? customText : prev.customStatus,
      customStatusEmoji: status === 'custom' ? customEmoji : prev.customStatusEmoji,
    }));
  };

  return (
    <UserProfileContext.Provider value={{ profile, updateProfile, setEnergyReadiness, setStatus }}>
      {children}
    </UserProfileContext.Provider>
  );
}

export function useUserProfile() {
  const context = useContext(UserProfileContext);
  if (!context) {
    throw new Error('useUserProfile must be used within UserProfileProvider');
  }
  return context;
}

// ══════════════════════════════════════════════════════════════════════════════
// UTILITY FUNCTIONS
// ══════════════════════════════════════════════════════════════════════════════

export type UserStatus = 'online' | 'away' | 'offline' | 'busy' | 'dnd' | 'available' | 'in-meeting' | 'deep-focus' | 'custom';

/**
 * Get user initials from name
 * Examples: "Jordan Smith" → "JS", "John" → "J"
 */
export function getUserInitials(name: string): string {
  if (!name) return '?';
  const parts = name.trim().split(' ');
  if (parts.length === 1) {
    return parts[0].charAt(0).toUpperCase();
  }
  return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
}

/**
 * Get status indicator color classes
 * Research: Slack's status colors (2024)
 */
export function getStatusColor(status: UserStatus): string {
  const statusColors: Record<UserStatus, string> = {
    online: 'bg-green-500',
    away: 'bg-yellow-500',
    offline: 'bg-gray-500',
    busy: 'bg-red-500',
    dnd: 'bg-red-600',
    available: 'bg-green-500',
    'in-meeting': 'bg-blue-500',
    'deep-focus': 'bg-purple-500',
    custom: 'bg-teal-500',
  };
  return statusColors[status] || statusColors.offline;
}

/**
 * Human-readable status label.
 * `customStatus` is shown verbatim when status is 'custom' or provided.
 */
export function getStatusLabel(status: UserStatus | string, customStatus?: string): string {
  if (customStatus) return customStatus;
  const labels: Record<string, string> = {
    online: 'Online',
    away: 'Away',
    offline: 'Offline',
    busy: 'Busy',
    dnd: 'Do Not Disturb',
    available: 'Available',
    'in-meeting': 'In a meeting',
    'deep-focus': 'Deep focus',
    custom: 'Custom',
  };
  return labels[status] || status;
}
