package main

import (
	"net/http"
	"time"

	"github.com/pion/webrtc/v4"
)

// createOffer supports the daemon's observed pending-peer flow: POST /peers
// with {} followed by POST /peers/{id}/offer with mediaTypes. This still makes
// a duplex experimental offer; the Sony recvonly/subscription path is unknown.
func (s *service) createOffer(w http.ResponseWriter, r *http.Request, b *bridge, id string) {
	p := b.getPeer(id)
	if p == nil {
		writeError(w, 404, "Peer not found")
		return
	}
	var request mediaTypes
	if err := decodeJSON(r, &request); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if !validMediaTypes(request) {
		writeError(w, http.StatusUnprocessableEntity, "Only captured CELT/Opus 16 kHz, 40 ms mediaTypes are supported")
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pc != nil {
		writeError(w, http.StatusNotImplemented, "Native renegotiation and remote-peer subscription are not implemented")
		return
	}
	pc, err := s.api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	defer func() {
		if p.pc == nil {
			_ = pc.Close()
		}
	}()
	out, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 16000, Channels: 2,
		SDPFmtpLine: "minptime=10;stereo=0;useinbandfec=1",
	}, "audio-"+id, "freedom-bridge")
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { s.forwardTrack(b, p, track) })
	if _, err := pc.AddTransceiverFromTrack(out,
		webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if _, err := pc.CreateDataChannel("freedom-bridge", nil); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		writeError(w, 500, err.Error())
		return
	}
	select {
	case <-webrtc.GatheringCompletePromise(pc):
	case <-time.After(10 * time.Second):
		writeError(w, http.StatusGatewayTimeout, "ICE gathering timed out")
		return
	}
	if b.getPeer(id) != p {
		writeError(w, 410, "Peer was removed while creating offer")
		return
	}
	local := pc.LocalDescription()
	if local == nil {
		writeError(w, 500, "No local SDP offer")
		return
	}
	p.pc, p.out = pc, out
	mid := "0"
	if match := audioMid.FindStringSubmatch(local.SDP); len(match) > 1 {
		mid = match[1]
	}
	writeJSON(w, http.StatusOK, map[string]any{"offer": map[string]any{
		"sdp": local.SDP, "mids": []map[string]string{{"mid": mid, "peerId": id}},
	}})
}
