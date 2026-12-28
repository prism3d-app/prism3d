use base64::{Engine, engine::general_purpose::STANDARD};
use jpeg_decoder::{Decoder, PixelFormat};
use jpeg_encoder::{ColorType, Encoder};
use prism3d_contracts::host::notification_attachments_v1::{MAX_JPEG_BYTES, Photo};

// Limit decoded dimensions before allocating.
const MAX_EDGE: u16 = 1920;
// RFC 2047 caps an encoded word at 75 ASCII characters including delimiters.
const WORD_BYTES: usize = 45;
const JPEG_QUALITY: u8 = 80;

pub(super) struct Upload {
    pub message: String,
    pub jpeg: Vec<u8>,
}

impl Upload {
    pub async fn prepare(message: &str, photo: Photo<'_>) -> Option<Self> {
        let jpeg = photo.bounded_jpeg()?;
        // ntfy trims X-Message and converts literal backslash-n after decoding.
        // Keep the original JSON text path if a header would change the text.
        if message.trim() != message || message.contains("\\n") {
            return None;
        }
        let jpeg = jpeg.to_vec();
        let jpeg = tokio::task::spawn_blocking(move || sanitize(&jpeg))
            .await
            .ok()??;
        Some(Self {
            message: encoded_message(message),
            jpeg,
        })
    }
}

fn sanitize(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut decoder = Decoder::new(bytes);
    decoder.read_info().ok()?;
    let info = decoder.info()?;
    if info.width > MAX_EDGE || info.height > MAX_EDGE {
        return None;
    }
    let color = match info.pixel_format {
        PixelFormat::L8 => ColorType::Luma,
        PixelFormat::RGB24 => ColorType::Rgb,
        PixelFormat::L16 | PixelFormat::CMYK32 => return None,
    };
    let pixels = decoder.decode().ok()?;
    // Re-encode pixels only. Do not forward EXIF, comments or trailing data.
    let mut jpeg = Vec::new();
    Encoder::new(&mut jpeg, JPEG_QUALITY)
        .encode(&pixels, info.width, info.height, color)
        .ok()?;
    (jpeg.len() <= MAX_JPEG_BYTES).then_some(jpeg)
}

fn encoded_message(mut message: &str) -> String {
    let mut header = String::new();
    while !message.is_empty() {
        let (word, rest) = message.split_at(message.floor_char_boundary(WORD_BYTES));
        if !header.is_empty() {
            header.push(' ');
        }
        header.push_str("=?UTF-8?B?");
        STANDARD.encode_string(word, &mut header);
        header.push_str("?=");
        message = rest;
    }
    header
}
