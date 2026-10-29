import { useEffect, useRef } from "react";
import { useLocalParticipant, useRoomContext } from "@livekit/components-react";
import { ConnectionState } from "livekit-client";

const JOIN_GRACE_MS = 30_000; // 30s warm-up window, same as MainStageProvider

interface ForceCamMicEnforcerProps {
  active: boolean;
}

/**
 * ForceCamMicEnforcer — guest-only stage-rule enforcer.
 * Authenticated users are covered by MainStageProvider's listener.
 * Guests bypass the provider, so we keep a lightweight listener here.
 * A 30s join grace is given before enforcement starts.
 */
export function ForceCamMicEnforcer({ active }: ForceCamMicEnforcerProps) {
  const room = useRoomContext();
  const { localParticipant, isCameraEnabled } = useLocalParticipant();
  const joinedAtRef = useRef<number>(0);

  useEffect(() => {
    if (active && joinedAtRef.current === 0) joinedAtRef.current = Date.now();
    if (!active) joinedAtRef.current = 0;
  }, [active]);

  useEffect(() => {
    if (!active || !localParticipant) return;
    if (room.state !== ConnectionState.Connected) return;
    let disposed = false;

    const enforce = async () => {
      if (disposed) return;
      if (room.state !== ConnectionState.Connected) return;
      // 30s join grace — camera may still be initialising
      if (joinedAtRef.current && Date.now() - joinedAtRef.current < JOIN_GRACE_MS) return;
      try {
        if (!isCameraEnabled) {
          await localParticipant.setCameraEnabled(true);
        }
      } catch {
        // Permission denied / no device — onMediaDeviceFailure surfaces it.
      }
    };

    void enforce();
    return () => { disposed = true; };
  }, [active, localParticipant, isCameraEnabled, room]);

  return null;
}
