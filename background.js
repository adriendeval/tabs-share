const RTC_CONFIG = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

let peerConnection = null;
let dataChannel = null;
let remoteTabId = null;

const encodeSignal = (payload) => btoa(encodeURIComponent(JSON.stringify(payload)));
const decodeSignal = (encoded) => {
  try {
    return JSON.parse(decodeURIComponent(atob(encoded)));
  } catch (error) {
    throw new Error('Invalid signaling code');
  }
};

const ensurePeerConnection = () => {
  if (peerConnection) {
    return peerConnection;
  }

  peerConnection = new RTCPeerConnection(RTC_CONFIG);

  peerConnection.ondatachannel = (event) => {
    bindDataChannel(event.channel);
  };

  return peerConnection;
};

const bindDataChannel = (channel) => {
  dataChannel = channel;

  dataChannel.onopen = () => {
    sendActiveTabUrl();
  };

  dataChannel.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message?.type === 'ACTIVE_TAB_URL' && message.url) {
        openOrUpdateRemoteTab(message.url);
      }
    } catch (error) {
      console.error('Invalid message received', error);
    }
  };

  dataChannel.onclose = () => {
    dataChannel = null;
  };
};

const collectIceCandidates = (pc) =>
  new Promise((resolve) => {
    const candidates = [];

    const onIceCandidate = (event) => {
      if (event.candidate) {
        candidates.push(event.candidate.toJSON());
        return;
      }

      pc.removeEventListener('icecandidate', onIceCandidate);
      resolve(candidates);
    };

    pc.addEventListener('icecandidate', onIceCandidate);
  });

const applyIceCandidates = async (pc, candidates = []) => {
  for (const candidate of candidates) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (error) {
      console.error('Failed to add ICE candidate', error);
    }
  }
};

const createOfferCode = async () => {
  const pc = ensurePeerConnection();
  bindDataChannel(pc.createDataChannel('tabs-share'));

  const candidatePromise = collectIceCandidates(pc);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const candidates = await candidatePromise;

  return encodeSignal({ sdp: pc.localDescription, candidates });
};

const acceptOfferCode = async (encodedOffer) => {
  const offerPayload = decodeSignal(encodedOffer);
  const pc = ensurePeerConnection();

  await pc.setRemoteDescription(new RTCSessionDescription(offerPayload.sdp));
  await applyIceCandidates(pc, offerPayload.candidates);

  const candidatePromise = collectIceCandidates(pc);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  const candidates = await candidatePromise;

  return encodeSignal({ sdp: pc.localDescription, candidates });
};

const acceptAnswerCode = async (encodedAnswer) => {
  const answerPayload = decodeSignal(encodedAnswer);
  const pc = ensurePeerConnection();

  await pc.setRemoteDescription(new RTCSessionDescription(answerPayload.sdp));
  await applyIceCandidates(pc, answerPayload.candidates);

  return { ok: true };
};

const getActiveTabUrl = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url || null;
};

const sendActiveTabUrl = async () => {
  if (!dataChannel || dataChannel.readyState !== 'open') {
    return;
  }

  const url = await getActiveTabUrl();
  if (!url) {
    return;
  }

  dataChannel.send(JSON.stringify({ type: 'ACTIVE_TAB_URL', url }));
};

const isShareableUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch (error) {
    return false;
  }
};

const openOrUpdateRemoteTab = async (url) => {
  if (!isShareableUrl(url)) {
    return;
  }

  if (remoteTabId) {
    try {
      await chrome.tabs.update(remoteTabId, { url, active: true });
      return;
    } catch (error) {
      remoteTabId = null;
    }
  }

  const tab = await chrome.tabs.create({ url, active: true });
  remoteTabId = tab.id;
};

chrome.tabs.onActivated.addListener(() => {
  sendActiveTabUrl();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (!changeInfo.url || !tab.active) {
    return;
  }

  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.id !== tabId) {
    return;
  }

  sendActiveTabUrl();
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  const run = async () => {
    switch (request?.type) {
      case 'CREATE_OFFER':
        return { code: await createOfferCode() };
      case 'ACCEPT_OFFER':
        return { code: await acceptOfferCode(request.code) };
      case 'ACCEPT_ANSWER':
        return await acceptAnswerCode(request.code);
      case 'SEND_ACTIVE_TAB':
        await sendActiveTabUrl();
        return { ok: true };
      default:
        return { error: 'Unknown request type' };
    }
  };

  run()
    .then(sendResponse)
    .catch((error) => {
      console.error(error);
      sendResponse({ error: error.message || 'Request failed' });
    });

  return true;
});
