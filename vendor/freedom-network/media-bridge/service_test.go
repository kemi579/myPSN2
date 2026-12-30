package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

const capturedMediaTypes = `{"mediaTypes":{"application":{"isRequired":true},"audio":{"isRequired":true,"opus":[{"bitrate":40,"channels":1,"codec":"CELT","ptime":40,"samplingRates":[16000]}]}}}`

func TestAudioDirectionUsesAudioSection(t *testing.T) {
	sdp := "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sendrecv\r\n"
	if got := audioDirection(sdp); got != "sendonly" {
		t.Fatalf("audio direction = %q, want sendonly", got)
	}
}

type testClient struct {
	pc   *webrtc.PeerConnection
	mic  *webrtc.TrackLocalStaticRTP
	recv chan *rtp.Packet
}

type testOffer struct {
	SDP  string `json:"sdp"`
	Mids []struct {
		Mid    string `json:"mid"`
		PeerID string `json:"peerId"`
	} `json:"mids"`
}

func TestTwoPeerOpusRelay(t *testing.T) {
	svc, err := newService(serviceConfig{hostingType: "test-bridge"})
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(svc)
	defer httpServer.Close()
	var bridgeResponse struct {
		Bridge struct {
			BridgeID string `json:"bridgeId"`
			Token    string `json:"bridgeToken"`
		} `json:"bridge"`
	}
	requestJSON(t, httpServer.URL+"/bridges", http.MethodPost, "{}", "", http.StatusOK, &bridgeResponse)
	bridgeID, token := bridgeResponse.Bridge.BridgeID, bridgeResponse.Bridge.Token
	if bridgeID == "" || token == "" {
		t.Fatal("missing bridge capability")
	}
	defer requestJSON(t, httpServer.URL+"/bridges/"+bridgeID, http.MethodDelete, "", token, http.StatusAccepted, nil)

	var firstOffer string
	newJoinedClient := func(pending bool) *testClient {
		var peerResponse struct {
			Peer struct {
				PeerID string    `json:"peerId"`
				Offer  testOffer `json:"offer"`
			} `json:"peer"`
		}
		body := capturedMediaTypes
		if pending {
			body = "{}"
		}
		requestJSON(t, httpServer.URL+"/bridges/"+bridgeID+"/peers", http.MethodPost,
			body, token, http.StatusCreated, &peerResponse)
		if pending {
			var offerResponse struct {
				Offer testOffer `json:"offer"`
			}
			requestJSON(t, httpServer.URL+"/bridges/"+bridgeID+"/peers/"+peerResponse.Peer.PeerID+"/offer",
				http.MethodPost, capturedMediaTypes, token, http.StatusOK, &offerResponse)
			peerResponse.Peer.Offer = offerResponse.Offer
		}
		if firstOffer == "" {
			firstOffer = peerResponse.Peer.Offer.SDP
		}
		if !strings.Contains(peerResponse.Peer.Offer.SDP, "opus/16000/2") ||
			len(peerResponse.Peer.Offer.Mids) == 0 {
			t.Fatal("server offer omitted the captured 16 kHz codec or native mids field")
		}
		pc, err := svc.api.NewPeerConnection(webrtc.Configuration{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = pc.Close() })
		mic, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypeOpus, ClockRate: 16000, Channels: 2,
			SDPFmtpLine: "minptime=10;stereo=0;useinbandfec=1",
		}, "mic", "test-client")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pc.AddTransceiverFromTrack(mic,
			webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
			t.Fatal(err)
		}
		client := &testClient{pc: pc, mic: mic, recv: make(chan *rtp.Packet, 16)}
		pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
			for {
				packet, _, err := track.ReadRTP()
				if err != nil {
					return
				}
				select {
				case client.recv <- packet:
				default:
				}
			}
		})
		if err := pc.SetRemoteDescription(webrtc.SessionDescription{
			Type: webrtc.SDPTypeOffer, SDP: peerResponse.Peer.Offer.SDP,
		}); err != nil {
			t.Fatal(err)
		}
		answer, err := pc.CreateAnswer(nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := pc.SetLocalDescription(answer); err != nil {
			t.Fatal(err)
		}
		select {
		case <-webrtc.GatheringCompletePromise(pc):
		case <-time.After(10 * time.Second):
			t.Fatal("client ICE gathering timeout")
		}
		answerBody, _ := json.Marshal(map[string]any{"answer": map[string]string{"sdp": pc.LocalDescription().SDP}})
		requestJSON(t, httpServer.URL+"/bridges/"+bridgeID+"/peers/"+peerResponse.Peer.PeerID+"/answer",
			http.MethodPost, string(answerBody), token, http.StatusNoContent, nil)
		return client
	}
	first := newJoinedClient(true)
	second := newJoinedClient(false)
	waitConnected(t, first.pc)
	waitConnected(t, second.pc)
	checkRTPRelay(t, first.mic, second.recv, 0x11)
	checkRTPRelay(t, second.mic, first.recv, 0x22)
	for _, line := range []string{"a=group:BUNDLE 0 1", "m=application", "a=sendrecv", "a=rtpmap:13 CN/8000"} {
		if !strings.Contains(firstOffer, line) {
			t.Fatalf("server offer missing %q", line)
		}
	}
}

func waitConnected(t *testing.T, pc *webrtc.PeerConnection) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if pc.ConnectionState() == webrtc.PeerConnectionStateConnected {
			return
		}
		if pc.ConnectionState() == webrtc.PeerConnectionStateFailed {
			t.Fatal("peer connection failed")
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("connection stayed %s", pc.ConnectionState().String())
}

func checkRTPRelay(t *testing.T, mic *webrtc.TrackLocalStaticRTP, recv <-chan *rtp.Packet, marker byte) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	var seq uint16
	for time.Now().Before(deadline) {
		packet := &rtp.Packet{Header: rtp.Header{Version: 2, PayloadType: 111,
			SequenceNumber: seq, Timestamp: uint32(seq) * 640, SSRC: 0x1234},
			Payload: []byte{0xf8, 0xff, marker}}
		if err := mic.WriteRTP(packet); err != nil {
			t.Fatal(err)
		}
		select {
		case got := <-recv:
			if len(got.Payload) == 3 && got.Payload[2] == marker {
				return
			}
		case <-time.After(40 * time.Millisecond):
		}
		seq++
	}
	t.Fatalf("RTP marker %x was not relayed", marker)
}

func requestJSON(t *testing.T, url, method, body, token string, expected int, out any) {
	t.Helper()
	req, err := http.NewRequest(method, url, bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("X-PSN-BRIDGE-TOKEN", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != expected {
		t.Fatalf("%s %s: got %d, want %d", method, url, resp.StatusCode, expected)
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			t.Fatal(fmt.Errorf("decode %s: %w", url, err))
		}
	}
}
