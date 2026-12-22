import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { profileForSession, readSessionState, type SessionState } from "@/lib/session";
import { useQQLayout } from "@/lib/layout-mode";
import { useStoreSelector } from "@/state/store-select";
import { InitialsAvatar } from "../Avatar";
import { profileInitials, profileLabel } from "../SidebarProfileMenu";

const Profile = createContext<ReturnType<typeof profileForSession>>(undefined);

export function QQProfileProvider({ children }: { children: ReactNode }) {
  const classic = useQQLayout();
  const profile = useStoreSelector((s) => s.config?.profile);
  const [session, setSession] = useState<SessionState | null>(null);
  useEffect(() => {
    if (!classic) return;
    let active = true;
    void readSessionState().then((next) => { if (active) setSession(next); });
    return () => { active = false; };
  }, [classic]);
  return <Profile value={classic ? profileForSession(profile, session) : undefined}>{children}</Profile>;
}

export function useQQName() {
  return profileLabel(useContext(Profile));
}

export function QQAvatar({ size }: { size: number }) {
  const profile = useContext(Profile);
  return <InitialsAvatar size={size} initials={profileInitials(profile)} avatarUrl={profile?.avatarUrl}
    fallback={<svg viewBox="0 0 120 120" aria-hidden="true" className="qq-kitten">
      <path fill="#fffdf5" d="M0 64Q6 58 13 61Q18 49 24 57H96Q101 48 109 57Q116 52 120 58V120H0Z"/>
      <path fill="#79b8e4" stroke="#487eb6" strokeWidth="2" d="M12 124Q16 72 60 72T108 124"/>
      <path fill="#fff5db" stroke="#ad683b" strokeWidth="2" d="M13 57 16 11Q18 6 40 24Q60 18 80 24Q102 6 104 11L107 57Q111 96 60 98Q9 96 13 57Z"/>
      <path fill="#f3a347" d="M14 60 17 12 40 25Q60 19 80 25L103 12 106 60Q77 73 60 43Q43 73 14 60"/>
      <path fill="#f8c0ab" d="M21 21 22 41 33 31M99 21 98 41 87 31"/>
      <path fill="#c36b35" d="M47 24 53 39 52 23M57 23 60 41 63 23M68 23 67 39 73 24"/>
      {[38,82].map((x) => <g key={x}><ellipse cx={x} cy="57" rx="8" ry="10" fill="#573624"/><circle cx={x-2} cy="53" r="3" fill="white"/></g>)}
      <path fill="#ec8a81" d="M54 68Q60 64 66 68L60 74Z"/>
      <path fill="none" stroke="#8e5638" strokeWidth="2" strokeLinecap="round" d="M51 75Q55 81 60 74Q65 81 69 75M29 70 7 67M29 75 9 79M91 70 113 67M91 75 111 79"/>
      <path fill="#bce3ff" stroke="#487eb6" strokeWidth="2" d="M24 89Q60 111 96 89L90 100 60 114 30 100Z"/>
      <path fill="none" stroke="#f4fbff" strokeWidth="2" strokeLinecap="round" d="M48 106 47 117M72 106 73 117"/>
      <path fill="none" stroke="#407bb1" strokeWidth="1.5" d="M60 113V120M30 109V120M90 109V120"/>
      <path fill="#f3a5a1" opacity=".55" d="M23 67a8 3 0 1 0 16 0a8 3 0 1 0-16 0M81 67a8 3 0 1 0 16 0a8 3 0 1 0-16 0"/>
    </svg>} />;
}
