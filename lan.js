(() => {
  const QR_ENCODER = 'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js';
  const QR_SCANNER = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js';
  const loadedScripts = new Map();

  function loadScript(src) {
    if (loadedScripts.has(src)) return loadedScripts.get(src);
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.onload = resolve;
      script.onerror = () => {
        loadedScripts.delete(src);
        reject(new Error('Could not load offline QR support.'));
      };
      document.head.append(script);
    });
    loadedScripts.set(src, promise);
    return promise;
  }

  async function transform(bytes, Stream, format) {
    const stream = new Blob([bytes]).stream().pipeThrough(new Stream(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  function toBase64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64(encoded) {
    const standard = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(standard + '='.repeat((4 - standard.length % 4) % 4));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  }

  async function encodeSignal(payload) {
    const raw = new TextEncoder().encode(JSON.stringify(payload));
    if (typeof CompressionStream === 'function') {
      try {
        return `UNNO1.Z.${toBase64(await transform(raw, CompressionStream, 'deflate'))}`;
      } catch (error) {
        console.warn('Signal compression unavailable; using uncompressed QR data.', error);
      }
    }
    return `UNNO1.J.${toBase64(raw)}`;
  }

  async function decodeSignal(text) {
    const match = /^UNNO1\.([ZJ])\.([A-Za-z0-9_-]+)$/.exec(String(text).trim());
    if (!match) throw new Error('That QR code is not a UNNO room signal.');
    let bytes = fromBase64(match[2]);
    if (match[1] === 'Z') {
      if (typeof DecompressionStream !== 'function') throw new Error('This browser cannot read compressed room QR codes.');
      bytes = await transform(bytes, DecompressionStream, 'deflate');
    }
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    if (payload.v !== 1 || !['offer', 'answer', 'wifi'].includes(payload.r) ||
        (payload.r !== 'wifi' && typeof payload.s !== 'string') ||
        (payload.r === 'wifi' && typeof payload.ssid !== 'string')) {
      throw new Error('The room QR code is incomplete or unsupported.');
    }
    return payload;
  }

  async function qrSvg(text) {
    await loadScript(QR_ENCODER);
    if (typeof window.qrcode !== 'function') throw new Error('The QR generator did not initialize.');
    const qr = window.qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();
    return qr.createSvgTag(4, 8);
  }

  function waitForIceGathering(pc, timeoutMs = 8000) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise(resolve => {
      let timer;
      const finish = () => {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      };
      const onChange = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      timer = setTimeout(finish, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  function attachChannel(channel, handlers) {
    channel.onopen = () => handlers.onOpen?.();
    channel.onclose = () => handlers.onClose?.();
    channel.onerror = event => handlers.onError?.(new Error(event.message || 'The room connection was interrupted.'));
    channel.onmessage = event => {
      try {
        const message = JSON.parse(event.data);
        if (!message || typeof message.type !== 'string') throw new Error('Invalid room message.');
        handlers.onMessage?.(message);
      } catch (error) {
        handlers.onError?.(error);
      }
    };
  }

  async function createHostPeer(handlers = {}) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const channel = pc.createDataChannel('unno-game', { ordered: true });
    attachChannel(channel, handlers);
    pc.onconnectionstatechange = () => handlers.onState?.(pc.connectionState);
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await waitForIceGathering(pc);
      return {
        pc,
        channel,
        offerSdp: pc.localDescription.sdp,
        acceptAnswer: sdp => pc.setRemoteDescription({ type: 'answer', sdp }),
        close: () => pc.close()
      };
    } catch (error) {
      pc.close();
      throw error;
    }
  }

  async function createClientPeer(offerSdp, handlers = {}) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    let channel;
    pc.ondatachannel = event => {
      channel = event.channel;
      attachChannel(channel, handlers);
    };
    pc.onconnectionstatechange = () => handlers.onState?.(pc.connectionState);
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await waitForIceGathering(pc);
      return {
        pc,
        answerSdp: pc.localDescription.sdp,
        get channel() { return channel; },
        close: () => pc.close()
      };
    } catch (error) {
      pc.close();
      throw error;
    }
  }

  async function startScanner(video, onCode, onError, focusPoint) {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera access requires HTTPS. You can paste a room QR code instead.');
    await loadScript(QR_SCANNER);
    if (typeof window.jsQR !== 'function') throw new Error('The QR scanner did not initialize.');
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false
    });
    const track = stream.getVideoTracks()[0];
    let focusHideTimer;
    let capabilities = {};
    try { capabilities = track.getCapabilities?.() || {}; }
    catch (error) { console.warn('Camera focus capabilities are unavailable.', error); }
    const modes = Array.isArray(capabilities.focusMode) ? capabilities.focusMode : [];
    const supportsPointsOfInterest = Object.prototype.hasOwnProperty.call(capabilities, 'pointsOfInterest');
    const tapFocusMode = modes.includes('single-shot') ? 'single-shot' : modes.includes('continuous') ? 'continuous' : null;
    try {
      video.srcObject = stream;
      await video.play();
    } catch (error) {
      stream.getTracks().forEach(track => track.stop());
      video.srcObject = null;
      throw error;
    }
    if (modes.includes('continuous')) {
      try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); }
      catch (error) { console.warn('Continuous camera focus is unavailable.', error); }
    }
    const focusAtPoint = async event => {
      if (event.button !== undefined && event.button !== 0) return;
      event.preventDefault();
      const rect = video.getBoundingClientRect();
      if (!rect.width || !rect.height || !video.videoWidth || !video.videoHeight) return;
      const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      if (focusPoint) {
        focusPoint.style.left = `${x * 100}%`;
        focusPoint.style.top = `${y * 100}%`;
        focusPoint.hidden = false;
        focusPoint.classList.add('visible');
        clearTimeout(focusHideTimer);
        focusHideTimer = setTimeout(() => {
          focusPoint.classList.remove('visible');
          focusPoint.hidden = true;
        }, 1100);
      }
      const focusConstraints = [];
      if (supportsPointsOfInterest) {
        const viewportRatio = rect.width / rect.height;
        const sourceRatio = video.videoWidth / video.videoHeight;
        const point = sourceRatio > viewportRatio
          ? { x: (video.videoWidth - video.videoHeight * viewportRatio) / 2 + x * video.videoHeight * viewportRatio, y: y * video.videoHeight }
          : { x: x * video.videoWidth, y: (video.videoHeight - video.videoWidth / viewportRatio) / 2 + y * video.videoWidth / viewportRatio };
        focusConstraints.push({ pointsOfInterest: [{ x: Math.round(point.x), y: Math.round(point.y) }] });
      }
      if (tapFocusMode) focusConstraints.push({ focusMode: tapFocusMode });
      if (focusConstraints.length) {
        try { await track.applyConstraints({ advanced: focusConstraints }); }
        catch (error) { console.warn('The camera could not focus at the selected point.', error); }
      }
    }
    video.addEventListener('pointerdown', focusAtPoint, { passive: false });
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    let active = true;
    let frame;
    let busy = false;
    let lastScan = 0;
    const stop = () => {
      active = false;
      cancelAnimationFrame(frame);
      clearTimeout(focusHideTimer);
      video.removeEventListener('pointerdown', focusAtPoint);
      stream.getTracks().forEach(track => track.stop());
      video.srcObject = null;
      if (focusPoint) {
        focusPoint.classList.remove('visible');
        focusPoint.hidden = true;
      }
    };
    const scan = timestamp => {
      if (!active) return;
      if (!busy && timestamp - lastScan >= 200 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth) {
        busy = true;
        lastScan = timestamp;
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        try {
          const image = context.getImageData(0, 0, canvas.width, canvas.height);
          const result = window.jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
          if (result?.data) {
            stop();
            onCode(result.data);
            return;
          }
        } catch (error) {
          stop();
          onError?.(error);
          return;
        }
        busy = false;
      }
      frame = requestAnimationFrame(scan);
    };
    frame = requestAnimationFrame(scan);
    return stop;
  }

  window.UNNO_LAN = {
    encodeSignal,
    decodeSignal,
    qrSvg,
    createHostPeer,
    createClientPeer,
    startScanner
  };
})();
