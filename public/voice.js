/**
 * Free Peer-to-Peer WebRTC Voice Call Manager for 2–5 players.
 * Uses our OWN authoritative WebSocket room connection for signaling —
 * ZERO third-party PeerJS cloud or paid voice SDKs required!
 */

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

export class VoiceCallManager {
  constructor({ sendSignal, onStatusChange, onSpeakingChange, onError }) {
    this.sendSignal = sendSignal;
    this.onStatusChange = onStatusChange || (() => {});
    this.onSpeakingChange = onSpeakingChange || (() => {});
    this.onError = onError || (() => {});

    this.myPlayerId = null;
    this.inCall = false;
    this.muted = false;
    this.localStream = null;
    this.iceServers = DEFAULT_ICE_SERVERS;
    this.peers = new Map(); // peerId -> { pc, audioEl, makingOffer, analyser, dataArray }
    this.speakingIds = new Set();

    this.audioCtx = null;
    this.localAnalyser = null;
    this.localData = null;
    this.speakingInterval = null;
  }

  setMyPlayerId(playerId) {
    this.myPlayerId = playerId;
  }

  async loadIceServers() {
    try {
      const res = await fetch('/api/ice-servers');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          this.iceServers = data.iceServers;
        }
      }
    } catch {
      this.iceServers = DEFAULT_ICE_SERVERS;
    }
  }

  isSupported() {
    return Boolean(
      typeof window !== 'undefined' &&
        window.RTCPeerConnection &&
        navigator.mediaDevices &&
        navigator.mediaDevices.getUserMedia
    );
  }

  async joinCall() {
    if (this.inCall) return true;
    if (!this.isSupported()) {
      this.onError('Voice calls require HTTPS and a modern browser with microphone access.');
      return false;
    }

    try {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        this.onError('Microphone permission denied. Allow mic access in browser settings to join the call.');
      } else {
        this.onError('Could not access microphone on this device.');
      }
      return false;
    }

    await this.loadIceServers();
    this.inCall = true;
    this.muted = false;
    this.setupLocalSpeakingDetector();
    this.sendSignal({ type: 'rtc_join', muted: false });
    this.emitStatus();
    return true;
  }

  toggleMute() {
    if (!this.inCall || !this.localStream) return this.muted;
    this.muted = !this.muted;
    for (const track of this.localStream.getAudioTracks()) {
      track.enabled = !this.muted;
    }
    this.sendSignal({ type: 'rtc_mute', muted: this.muted });
    if (this.muted && this.myPlayerId && this.speakingIds.has(this.myPlayerId)) {
      this.speakingIds.delete(this.myPlayerId);
      this.onSpeakingChange(new Set(this.speakingIds));
    }
    this.emitStatus();
    return this.muted;
  }

  leaveCall({ notifyServer = true } = {}) {
    if (!this.inCall && !this.localStream && this.peers.size === 0) return;

    this.inCall = false;
    this.muted = false;

    clearInterval(this.speakingInterval);
    this.speakingInterval = null;
    this.localAnalyser = null;
    this.localData = null;

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
      this.localStream = null;
    }

    for (const peerId of [...this.peers.keys()]) {
      this.removePeer(peerId);
    }

    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }

    this.speakingIds.clear();
    this.onSpeakingChange(new Set());

    if (notifyServer) {
      this.sendSignal({ type: 'rtc_leave' });
    }
    this.emitStatus();
  }

  ensureAudioContext() {
    if (this.audioCtx) return this.audioCtx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      this.audioCtx = new AC();
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }
    } catch {
      return null;
    }
    return this.audioCtx;
  }

  setupLocalSpeakingDetector() {
    const ctx = this.ensureAudioContext();
    if (!ctx || !this.localStream) return;
    try {
      const source = ctx.createMediaStreamSource(this.localStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.localAnalyser = analyser;
      this.localData = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      // Optional visual indicator
    }

    clearInterval(this.speakingInterval);
    this.speakingInterval = setInterval(() => this.pollSpeakingLevels(), 140);
  }

  attachRemoteSpeakingDetector(peer, stream) {
    const ctx = this.ensureAudioContext();
    if (!ctx) return;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      peer.analyser = analyser;
      peer.dataArray = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      // Optional
    }
  }

  isSpeakingLevel(analyser, dataArray) {
    if (!analyser || !dataArray) return false;
    analyser.getByteFrequencyData(dataArray);
    let sum = 0;
    for (let i = 0; i < dataArray.length; i++) sum += dataArray[i];
    const avg = sum / dataArray.length;
    return avg > 18;
  }

  pollSpeakingLevels() {
    const next = new Set();
    if (this.inCall && !this.muted && this.myPlayerId && this.isSpeakingLevel(this.localAnalyser, this.localData)) {
      next.add(this.myPlayerId);
    }
    for (const [peerId, peer] of this.peers.entries()) {
      if (peer.analyser && peer.dataArray && this.isSpeakingLevel(peer.analyser, peer.dataArray)) {
        next.add(peerId);
      }
    }

    let changed = next.size !== this.speakingIds.size;
    if (!changed) {
      for (const id of next) {
        if (!this.speakingIds.has(id)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.speakingIds = next;
      this.onSpeakingChange(new Set(this.speakingIds));
    }
  }

  syncPeers(players) {
    if (!this.inCall || !this.myPlayerId) return;
    const activeVoicePeerIds = new Set(
      players
        .filter((p) => p.inVoice && p.connected && p.id !== this.myPlayerId)
        .map((p) => p.id)
    );

    // Close peers who left voice
    for (const peerId of [...this.peers.keys()]) {
      if (!activeVoicePeerIds.has(peerId)) {
        this.removePeer(peerId);
      }
    }

    // Create connections for newly discovered voice peers
    for (const peerId of activeVoicePeerIds) {
      if (!this.peers.has(peerId)) {
        // Deterministic initiator: higher ID sends initial offer to avoid glare
        const shouldOffer = String(this.myPlayerId) > String(peerId);
        this.createPeer(peerId, { createOfferNow: shouldOffer });
      }
    }
  }

  createPeer(peerId, { createOfferNow = false } = {}) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.style.display = 'none';
    document.body.appendChild(audioEl);

    const peer = {
      pc,
      audioEl,
      makingOffer: false,
      analyser: null,
      dataArray: null,
      pendingCandidates: [],
    };
    this.peers.set(peerId, peer);

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    }

    pc.addEventListener('icecandidate', (event) => {
      if (event.candidate) {
        this.sendSignal({
          type: 'rtc_signal',
          toPlayerId: peerId,
          data: { candidate: event.candidate },
        });
      }
    });

    pc.addEventListener('track', (event) => {
      const [remoteStream] = event.streams;
      if (remoteStream) {
        audioEl.srcObject = remoteStream;
        audioEl.play().catch(() => {
          // Some mobile browsers wait for next gesture
        });
        this.attachRemoteSpeakingDetector(peer, remoteStream);
      }
    });

    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') {
        this.onError('Direct voice link failed on this network (strict mobile firewall). Try text chat or Wi-Fi.');
      }
      this.emitStatus();
    });

    if (createOfferNow) {
      this.sendOffer(peerId, peer);
    }

    return peer;
  }

  async sendOffer(peerId, peer) {
    try {
      peer.makingOffer = true;
      const offer = await peer.pc.createOffer();
      await peer.pc.setLocalDescription(offer);
      this.sendSignal({
        type: 'rtc_signal',
        toPlayerId: peerId,
        data: { description: peer.pc.localDescription },
      });
    } catch {
      // Ignore transient signaling error
    } finally {
      peer.makingOffer = false;
    }
  }

  async handlePeerJoined(peerId) {
    if (!this.inCall || !peerId || peerId === this.myPlayerId) return;
    if (!this.peers.has(peerId)) {
      const shouldOffer = String(this.myPlayerId) > String(peerId);
      this.createPeer(peerId, { createOfferNow: shouldOffer });
    }
  }

  handlePeerLeft(peerId) {
    this.removePeer(peerId);
  }

  async handleSignal({ fromPlayerId, data }) {
    if (!this.inCall || !fromPlayerId || !data) return;
    const peer = this.peers.get(fromPlayerId) || this.createPeer(fromPlayerId, { createOfferNow: false });
    const pc = peer.pc;
    const polite = String(this.myPlayerId) < String(fromPlayerId);

    try {
      if (data.description) {
        const desc = data.description;
        const offerCollision = desc.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
        if (offerCollision && !polite) {
          return;
        }
        await pc.setRemoteDescription(desc);
        if (desc.type === 'offer') {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          this.sendSignal({
            type: 'rtc_signal',
            toPlayerId: fromPlayerId,
            data: { description: pc.localDescription },
          });
        }
        // Flush queued ICE candidates
        while (peer.pendingCandidates.length > 0) {
          const cand = peer.pendingCandidates.shift();
          await pc.addIceCandidate(cand).catch(() => {});
        }
      } else if (data.candidate) {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          await pc.addIceCandidate(data.candidate).catch(() => {});
        } else {
          peer.pendingCandidates.push(data.candidate);
        }
      }
    } catch {
      // Ignore stale ICE / SDP errors
    }
  }

  removePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    try {
      peer.pc.close();
    } catch {
      // Ignore
    }
    try {
      peer.audioEl.srcObject = null;
      peer.audioEl.remove();
    } catch {
      // Ignore
    }
    this.peers.delete(peerId);
    if (this.speakingIds.delete(peerId)) {
      this.onSpeakingChange(new Set(this.speakingIds));
    }
    this.emitStatus();
  }

  emitStatus() {
    this.onStatusChange({
      inCall: this.inCall,
      muted: this.muted,
      connectedPeers: [...this.peers.values()].filter((p) => p.pc.connectionState === 'connected').length,
    });
  }
}
