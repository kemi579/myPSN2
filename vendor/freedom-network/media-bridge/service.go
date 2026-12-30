package main

import (
	"bytes"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/interceptor"
	"github.com/pion/webrtc/v4"
)

// This service deliberately implements only a two-peer, duplex RTP experiment.
// Sony's captured first offer is recvonly, and its later subscription and
// renegotiation messages are not yet known. Do not present this as native voice.
const maxPeers = 2

var audioMid = regexp.MustCompile(`(?m)^a=mid:([^\r\n]+)`)
var opus16 = regexp.MustCompile(`(?im)^a=rtpmap:\d+\s+opus/16000/2\s*$`)

type serviceConfig struct {
	hostingType string
	publicIP    string
	internalKey string
}

type service struct {
	cfg     serviceConfig
	api     *webrtc.API
	mu      sync.RWMutex
	bridges map[string]*bridge
}

type bridge struct {
	id      string
	token   string
	hosting string
	mu      sync.RWMutex
	peers   map[string]*peer
}

type peer struct {
	id        string
	pc        *webrtc.PeerConnection
	out       *webrtc.TrackLocalStaticRTP
	mu        sync.Mutex
	answered  atomic.Bool
	received  atomic.Uint64
	forwarded atomic.Uint64
	lastErr   atomic.Value
}

type mediaTypes struct {
	MediaTypes struct {
		Application struct {
			IsRequired bool `json:"isRequired"`
		} `json:"application"`
		Audio struct {
			IsRequired bool `json:"isRequired"`
			Opus       []struct {
				Bitrate       int    `json:"bitrate"`
				Channels      int    `json:"channels"`
				Codec         string `json:"codec"`
				Ptime         int    `json:"ptime"`
				SamplingRates []int  `json:"samplingRates"`
			} `json:"opus"`
		} `json:"audio"`
	} `json:"mediaTypes"`
}

func newService(cfg serviceConfig) (*service, error) {
	if cfg.hostingType == "" {
		cfg.hostingType = "freedom-experimental"
	}
	if cfg.publicIP != "" {
		// Pion advertises this as an ICE host candidate. Validate before use.
		if ip := parseIP(cfg.publicIP); ip == nil || !ip.IsGlobalUnicast() {
			return nil, errors.New("FREEDOM_MEDIA_PUBLIC_IP must be a global unicast IP")
		}
	}
	media := &webrtc.MediaEngine{}
	for _, codec := range []webrtc.RTPCodecParameters{
		{RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypeOpus, ClockRate: 16000, Channels: 2,
			SDPFmtpLine: "minptime=10;stereo=0;useinbandfec=1",
		}, PayloadType: 111},
		{RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: "audio/CN", ClockRate: 8000,
		}, PayloadType: 13},
	} {
		if err := media.RegisterCodec(codec, webrtc.RTPCodecTypeAudio); err != nil {
			return nil, fmt.Errorf("register audio codec: %w", err)
		}
	}
	registry := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(media, registry); err != nil {
		return nil, fmt.Errorf("register WebRTC interceptors: %w", err)
	}
	settings := webrtc.SettingEngine{}
	if cfg.publicIP != "" {
		settings.SetNAT1To1IPs([]string{cfg.publicIP}, webrtc.ICECandidateTypeHost)
	}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(media),
		webrtc.WithInterceptorRegistry(registry), webrtc.WithSettingEngine(settings))
	return &service{cfg: cfg, api: api, bridges: make(map[string]*bridge)}, nil
}

func parseIP(value string) net.IP { return net.ParseIP(value) }

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.cfg.internalKey != "" && !equalSecret(r.Header.Get("X-Freedom-Media-Key"), s.cfg.internalKey) {
		writeError(w, http.StatusUnauthorized, "Missing or invalid internal key")
		return
	}
	if r.URL.Path == "/health" && r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, map[string]any{
			"ready": true, "mode": "two-peer-duplex-prototype", "nativeCompatible": false,
			"reason": "Sony first offer is recvonly; native mids, data-channel control and renegotiation are unverified",
		})
		return
	}
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) == 1 && parts[0] == "bridges" && r.Method == http.MethodPost {
		s.createBridge(w, r)
		return
	}
	if len(parts) < 2 || parts[0] != "bridges" {
		writeError(w, http.StatusNotFound, "Unknown media route")
		return
	}
	b := s.getBridge(parts[1])
	if b == nil {
		writeError(w, http.StatusNotFound, "Bridge not found")
		return
	}
	if !equalSecret(r.Header.Get("X-PSN-BRIDGE-TOKEN"), b.token) {
		writeError(w, http.StatusForbidden, "Invalid bridge token")
		return
	}
	switch {
	case len(parts) == 2 && r.Method == http.MethodGet:
		b.mu.RLock()
		items := make([]map[string]string, 0, len(b.peers))
		for _, p := range b.peers {
			items = append(items, map[string]string{"peerId": p.id})
		}
		b.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"bridge": map[string]any{"bridgeId": b.id, "peers": items}})
	case len(parts) == 2 && r.Method == http.MethodDelete:
		s.deleteBridge(w, b)
	case len(parts) == 3 && parts[2] == "peers" && r.Method == http.MethodPost:
		s.createPeer(w, r, b)
	case len(parts) == 3 && parts[2] == "peers" && r.Method == http.MethodGet:
		b.mu.RLock()
		items := make([]map[string]string, 0, len(b.peers))
		for _, p := range b.peers {
			items = append(items, map[string]string{"peerId": p.id})
		}
		b.mu.RUnlock()
		writeJSON(w, http.StatusOK, map[string]any{"peers": items})
	case len(parts) == 4 && parts[2] == "peers" && r.Method == http.MethodDelete:
		s.deletePeer(w, b, parts[3])
	case len(parts) == 5 && parts[2] == "peers" && parts[4] == "answer" && r.Method == http.MethodPost:
		s.setAnswer(w, r, b, parts[3])
	case len(parts) == 5 && parts[2] == "peers" && parts[4] == "stats" && r.Method == http.MethodGet:
		s.peerStats(w, b, parts[3])
	case len(parts) == 5 && parts[2] == "peers" && parts[4] == "offer" && r.Method == http.MethodPost:
		s.createOffer(w, r, b, parts[3])
	default:
		writeError(w, http.StatusNotFound, "Unknown media route")
	}
}

func (s *service) createBridge(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(body) != 0 {
		writeError(w, http.StatusBadRequest, "Create bridge body must be {}")
		return
	}
	id, err := newID()
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	token, err := randomHex(32)
	if err != nil {
		writeError(w, 500, err.Error())
		return
	}
	b := &bridge{id: id, token: token, hosting: s.cfg.hostingType, peers: make(map[string]*peer)}
	s.mu.Lock()
	s.bridges[id] = b
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"bridge": map[string]string{
		"bridgeId": id, "bridgeToken": token, "bridgeHostingType": b.hosting,
	}})
}

func (s *service) createPeer(w http.ResponseWriter, r *http.Request, b *bridge) {
	// The console's peer-create request can be literal {}. It then asks the
	// separate /offer operation for media. The captured mobile app instead
	// supplies mediaTypes immediately and receives the offer in this response.
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeError(w, 400, err.Error())
		return
	}
	raw = bytes.TrimSpace(raw)
	var fields map[string]json.RawMessage
	if len(raw) == 0 || raw[0] != '{' || json.Unmarshal(raw, &fields) != nil {
		writeError(w, 400, "Peer body must be a JSON object")
		return
	}
	if len(fields) == 0 {
		b.mu.Lock()
		if len(b.peers) >= maxPeers {
			b.mu.Unlock()
			writeError(w, 501, "Prototype supports two peers")
			return
		}
		id, err := newID()
		if err != nil {
			b.mu.Unlock()
			writeError(w, 500, err.Error())
			return
		}
		b.peers[id] = &peer{id: id}
		b.mu.Unlock()
		writeJSON(w, http.StatusCreated, map[string]any{"peer": map[string]string{
			"peerId": id, "bridgeHostingType": b.hosting,
		}})
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	var request mediaTypes
	if err := decodeJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if !validMediaTypes(request) {
		writeError(w, http.StatusUnprocessableEntity, "Only captured CELT/Opus 16 kHz, 40 ms mediaTypes are supported")
		return
	}
	b.mu.Lock()
	if len(b.peers) >= maxPeers {
		b.mu.Unlock()
		writeError(w, http.StatusNotImplemented, "Prototype supports two peers; Opus mixing is not implemented")
		return
	}
	id, err := newID()
	if err != nil {
		b.mu.Unlock()
		writeError(w, 500, err.Error())
		return
	}
	pc, err := s.api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		b.mu.Unlock()
		writeError(w, 500, err.Error())
		return
	}
	out, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
		MimeType: webrtc.MimeTypeOpus, ClockRate: 16000, Channels: 2,
		SDPFmtpLine: "minptime=10;stereo=0;useinbandfec=1",
	}, "audio-"+id, "freedom-bridge")
	if err != nil {
		b.mu.Unlock()
		_ = pc.Close()
		writeError(w, 500, err.Error())
		return
	}
	p := &peer{id: id, pc: pc, out: out}
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { s.forwardTrack(b, p, track) })
	if _, err = pc.AddTransceiverFromTrack(out,
		webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
		b.mu.Unlock()
		_ = pc.Close()
		writeError(w, 500, err.Error())
		return
	}
	if _, err = pc.CreateDataChannel("freedom-bridge", nil); err != nil {
		b.mu.Unlock()
		_ = pc.Close()
		writeError(w, 500, err.Error())
		return
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		b.mu.Unlock()
		_ = pc.Close()
		writeError(w, 500, err.Error())
		return
	}
	if err = pc.SetLocalDescription(offer); err != nil {
		b.mu.Unlock()
		_ = pc.Close()
		writeError(w, 500, err.Error())
		return
	}
	b.peers[id] = p
	b.mu.Unlock()
	select {
	case <-webrtc.GatheringCompletePromise(pc):
	case <-time.After(10 * time.Second):
		b.mu.Lock()
		delete(b.peers, id)
		b.mu.Unlock()
		_ = pc.Close()
		writeError(w, http.StatusGatewayTimeout, "ICE gathering timed out")
		return
	}
	local := pc.LocalDescription()
	if local == nil {
		writeError(w, 500, "No local SDP offer")
		return
	}
	mid := "0"
	if match := audioMid.FindStringSubmatch(local.SDP); len(match) > 1 {
		mid = match[1]
	}
	writeJSON(w, http.StatusCreated, map[string]any{"peer": map[string]any{
		"peerId": id, "bridgeHostingType": b.hosting,
		"offer": map[string]any{"sdp": local.SDP,
			"mids": []map[string]string{{"mid": mid, "peerId": id}}},
	}})
}

func validMediaTypes(m mediaTypes) bool {
	if !m.MediaTypes.Application.IsRequired || !m.MediaTypes.Audio.IsRequired || len(m.MediaTypes.Audio.Opus) != 1 {
		return false
	}
	op := m.MediaTypes.Audio.Opus[0]
	return op.Codec == "CELT" && op.Bitrate == 40 && op.Channels == 1 && op.Ptime == 40 &&
		len(op.SamplingRates) == 1 && op.SamplingRates[0] == 16000
}

// audioDirection reads the negotiated direction from the audio media section.
// A data channel may independently advertise sendrecv, so a whole-SDP search
// can misclassify Sony's observed audio sendonly answer.
func audioDirection(sdp string) string {
	inAudio := false
	for _, line := range strings.Split(strings.ReplaceAll(sdp, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "m=") {
			inAudio = strings.HasPrefix(line, "m=audio ")
			continue
		}
		if inAudio {
			switch line {
			case "a=sendrecv", "a=sendonly", "a=recvonly", "a=inactive":
				return strings.TrimPrefix(line, "a=")
			}
		}
	}
	return ""
}

func (s *service) setAnswer(w http.ResponseWriter, r *http.Request, b *bridge, id string) {
	p := b.getPeer(id)
	if p == nil {
		writeError(w, 404, "Peer not found")
		return
	}
	var body struct {
		Answer struct {
			SDP string `json:"sdp"`
		} `json:"answer"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeError(w, 400, err.Error())
		return
	}
	if !opus16.MatchString(body.Answer.SDP) {
		writeError(w, http.StatusUnprocessableEntity, "Answer must negotiate Opus/16000/2; standard 48 kHz browser Opus is unsupported")
		return
	}
	if audioDirection(body.Answer.SDP) != "sendrecv" {
		writeError(w, http.StatusNotImplemented, "Captured Sony sendonly answer requires a separate receive subscription path")
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.answered.Load() {
		writeError(w, 409, "Answer already set")
		return
	}
	if p.pc == nil {
		writeError(w, 409, "Peer has no offer yet")
		return
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: body.Answer.SDP}); err != nil {
		writeError(w, http.StatusUnprocessableEntity, "Invalid WebRTC answer: "+err.Error())
		return
	}
	p.answered.Store(true)
	w.WriteHeader(http.StatusNoContent)
}

func (s *service) forwardTrack(b *bridge, source *peer, track *webrtc.TrackRemote) {
	codec := track.Codec().RTPCodecCapability
	if !strings.EqualFold(codec.MimeType, webrtc.MimeTypeOpus) || codec.ClockRate != 16000 {
		source.lastErr.Store("Inbound RTP codec is not Opus/16000")
		return
	}
	for {
		packet, _, err := track.ReadRTP()
		if err != nil {
			return
		}
		source.received.Add(1)
		b.mu.RLock()
		for _, dest := range b.peers {
			if dest != source && dest.answered.Load() {
				if err := dest.out.WriteRTP(packet); err == nil {
					dest.forwarded.Add(1)
				}
			}
		}
		b.mu.RUnlock()
	}
}

func (s *service) peerStats(w http.ResponseWriter, b *bridge, id string) {
	p := b.getPeer(id)
	if p == nil {
		writeError(w, 404, "Peer not found")
		return
	}
	p.mu.Lock()
	pc := p.pc
	p.mu.Unlock()
	answered := p.answered.Load()
	lastErr, _ := p.lastErr.Load().(string)
	if pc == nil {
		writeJSON(w, 200, map[string]any{"peerId": p.id, "answered": false,
			"connectionState": "pending-offer", "receivedRtpPackets": 0, "forwardedRtpPackets": 0})
		return
	}
	writeJSON(w, 200, map[string]any{
		"peerId": p.id, "answered": answered,
		"connectionState":     pc.ConnectionState().String(),
		"iceConnectionState":  pc.ICEConnectionState().String(),
		"receivedRtpPackets":  p.received.Load(),
		"forwardedRtpPackets": p.forwarded.Load(),
		"lastError":           lastErr,
	})
}

func (s *service) deletePeer(w http.ResponseWriter, b *bridge, id string) {
	b.mu.Lock()
	p := b.peers[id]
	delete(b.peers, id)
	b.mu.Unlock()
	if p == nil {
		writeError(w, 404, "Peer not found")
		return
	}
	if p.pc != nil {
		_ = p.pc.Close()
	}
	w.WriteHeader(http.StatusAccepted)
}

func (s *service) deleteBridge(w http.ResponseWriter, b *bridge) {
	s.mu.Lock()
	delete(s.bridges, b.id)
	s.mu.Unlock()
	b.mu.Lock()
	peers := b.peers
	b.peers = make(map[string]*peer)
	b.mu.Unlock()
	for _, p := range peers {
		if p.pc != nil {
			_ = p.pc.Close()
		}
	}
	w.WriteHeader(http.StatusAccepted)
}

func (s *service) getBridge(id string) *bridge {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.bridges[id]
}

func (b *bridge) getPeer(id string) *peer {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.peers[id]
}

func decodeJSON(r *http.Request, out any) error {
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<20))
	if err := dec.Decode(out); err != nil {
		return err
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return errors.New("Extra JSON after request body")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]any{"error": map[string]string{"message": message}})
}

func equalSecret(value, expected string) bool {
	return len(value) == len(expected) && subtle.ConstantTimeCompare([]byte(value), []byte(expected)) == 1
}

func randomHex(n int) (string, error) {
	data := make([]byte, n)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	return hex.EncodeToString(data), nil
}

func newID() (string, error) {
	data := make([]byte, 16)
	if _, err := rand.Read(data); err != nil {
		return "", err
	}
	data[6] = data[6]&0x0f | 0x40
	data[8] = data[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", data[0:4], data[4:6], data[6:8], data[8:10], data[10:16]), nil
}
