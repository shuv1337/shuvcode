use std::sync::Arc;

use ring::digest::{SHA256, digest};
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme};

/// Authenticate the chain, time and DNS name against built-in roots, then require the
/// exact SHA-256 of the leaf's DER SubjectPublicKeyInfo. Never share sessions across pins.
/// The ordinary ring fallback lacks hybrid key exchange, so select rustls's full
/// AWS-LC defaults explicitly even when the host application also uses ring.
///
/// ```
/// use rustls::{NamedGroup, ClientConnection, ServerConnection, ServerConfig};
/// use rustls::pki_types::PrivatePkcs8KeyDer;
/// use std::sync::Arc;
/// let cert = rcgen::generate_simple_self_signed(vec!["localhost".into()]).unwrap();
/// use rcgen::PublicKeyData;
/// let pin = ring::digest::digest(&ring::digest::SHA256, &cert.signing_key.subject_public_key_info());
/// let pin: [u8; 32] = pin.as_ref().try_into().unwrap();
/// assert!(net_trust::verify_leaf_pin(cert.cert.der(), pin).is_ok());
/// let mut wrong = pin;
/// wrong[31] ^= 1;
/// assert!(net_trust::verify_leaf_pin(cert.cert.der(), wrong).is_err());
/// let cert_hash = ring::digest::digest(&ring::digest::SHA256, cert.cert.der());
/// assert!(net_trust::verify_leaf_pin(cert.cert.der(), cert_hash.as_ref().try_into().unwrap()).is_err());
/// assert!(net_trust::verify_leaf_pin(&vec![0; 10].into(), pin).is_err());
/// let cfg = net_trust::pinned_leaf_config(pin);
/// let provider = cfg.crypto_provider().clone();
/// assert_eq!(provider.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
/// assert!(provider.kx_groups.iter().any(|g| g.name() == NamedGroup::X25519));
/// let mut client = ClientConnection::new(cfg, "localhost".try_into().unwrap()).unwrap();
/// let key = PrivatePkcs8KeyDer::from(cert.signing_key.serialize_der());
/// let legacy = ServerConfig::builder_with_provider(provider.clone())
///     .with_protocol_versions(&[&rustls::version::TLS12]).unwrap()
///     .with_no_client_auth().with_single_cert(vec![cert.cert.der().clone()], key.clone_key().into()).unwrap();
/// let mut legacy = ServerConnection::new(Arc::new(legacy)).unwrap();
/// let srv = ServerConfig::builder_with_provider(provider)
///     .with_protocol_versions(&[&rustls::version::TLS13]).unwrap()
///     .with_no_client_auth().with_single_cert(vec![cert.cert.der().clone()], key.into()).unwrap();
/// let mut server = ServerConnection::new(Arc::new(srv)).unwrap();
/// let mut hello = Vec::new();
/// client.write_tls(&mut hello).unwrap();
/// legacy.read_tls(&mut hello.as_slice()).unwrap();
/// assert!(matches!(legacy.process_new_packets(), Err(rustls::Error::PeerIncompatible(_))));
/// server.read_tls(&mut hello.as_slice()).unwrap();
/// server.process_new_packets().unwrap();
/// assert_eq!(server.negotiated_key_exchange_group().unwrap().name(), NamedGroup::X25519MLKEM768);
/// let mut reply = Vec::new();
/// server.write_tls(&mut reply).unwrap();
/// client.read_tls(&mut reply.as_slice()).unwrap();
/// // A matching pin alone must never authorize a self-signed certificate.
/// assert!(matches!(client.process_new_packets(), Err(rustls::Error::InvalidCertificate(
///     rustls::CertificateError::UnknownIssuer))));
/// ```
#[allow(
    clippy::expect_used,
    reason = "Built-in roots and AWS-LC TLS 1.3 support are compile-time invariants"
)]
pub fn pinned_leaf_config(spki_sha256: [u8; 32]) -> Arc<ClientConfig> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let webpki = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .expect("compiled-in WebPKI roots");
    Arc::new(
        ClientConfig::builder_with_provider(provider)
            .with_protocol_versions(&[&rustls::version::TLS13])
            .expect("AWS-LC supports TLS 1.3")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(PinnedLeaf {
                webpki,
                spki_sha256,
            }))
            .with_no_client_auth(),
    )
}

#[derive(Debug)]
struct PinnedLeaf {
    webpki: Arc<WebPkiServerVerifier>,
    spki_sha256: [u8; 32],
}

impl ServerCertVerifier for PinnedLeaf {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let verified = self
            .webpki
            .verify_server_cert(leaf, chain, name, ocsp, now)?;
        verify_leaf_pin(leaf, self.spki_sha256)?;
        Ok(verified)
    }

    fn verify_tls12_signature(
        &self,
        _: &[u8],
        _: &CertificateDer<'_>,
        _: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        Err(Error::General("Pinned sessions require TLS 1.3".into()))
    }

    fn verify_tls13_signature(
        &self,
        msg: &[u8],
        cert: &CertificateDer<'_>,
        sig: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.webpki.verify_tls13_signature(msg, cert, sig)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

/// Check only the additional SPKI constraint. Callers must authenticate the certificate
/// with WebPKI first. For TLS use [pinned_leaf_config] which requires both.
pub fn verify_leaf_pin(leaf: &CertificateDer<'_>, expected: [u8; 32]) -> Result<(), Error> {
    let spki = rustls::server::ParsedCertificate::try_from(leaf)?.subject_public_key_info();
    if digest(&SHA256, spki.as_ref()).as_ref() != expected {
        return Err(Error::InvalidCertificate(
            rustls::CertificateError::ApplicationVerificationFailure,
        ));
    }
    Ok(())
}
