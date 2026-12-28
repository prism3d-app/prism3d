//! A prepared plate is a bounded core mesh package, not a desktop project.

mod model;
#[cfg(test)]
mod tests;

use std::{
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
};

use prism3d_contracts::slicer_v2::Failure;
use roxmltree::{Document, Node};
use zip::{ZipArchive, ZipWriter, unstable::read::ZipIterable, write::SimpleFileOptions};

const TYPES: &str = "[Content_Types].xml";
const RELS: &str = "_rels/.rels";
const MODEL: &str = "3D/3dmodel.model";
const CT_NS: &str = "http://schemas.openxmlformats.org/package/2006/content-types";
const REL_NS: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const MODEL_REL: &str = "http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel";
const MODEL_TYPE: &str = "application/vnd.ms-package.3dmanufacturing-3dmodel+xml";
const REL_TYPE: &str = "application/vnd.openxmlformats-package.relationships+xml";
const TYPES_XML: &str = concat!(
    r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">"#,
    r#"<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>"#,
    r#"<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>"#,
    "</Types>"
);
const RELS_XML: &str = concat!(
    r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"#,
    r#"<Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" "#,
    r#"Target="/3D/3dmodel.model"/></Relationships>"#
);

// Bound parsing in Workspace as well as execution in the child. These are
// limits for the prepared mesh adapter, not the Library's import limits.
const ARCHIVE_BYTES: u64 = 16 * 1024 * 1024;
const MODEL_BYTES: u64 = 16 * 1024 * 1024;
const OPC_BYTES: u64 = 16 * 1024;
const MODEL_NODES: u32 = 250_000;

pub(super) async fn stage(input: &Path, output: PathBuf) -> Result<(), Failure> {
    // The sandbox owns the scratch directory; the worker holds the read lease.
    // Move both open handles into the bounded blocking parser. If cancelled,
    // it can finish only its private, already-open file, never publish a result.
    let input = tokio::fs::File::open(input)
        .await
        .or(Err(Failure::InvalidInput))?;
    if input.metadata().await.or(Err(Failure::InvalidInput))?.len() > ARCHIVE_BYTES {
        return Err(Failure::Limit);
    }
    let output = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(output)
        .await
        .or(Err(Failure::DiskFull))?;
    let input = input.into_std().await;
    let output = output.into_std().await;
    tokio::task::spawn_blocking(move || prepare(input, output))
        .await
        .or(Err(Failure::Stopped))?
}

fn prepare(mut input: File, output: File) -> Result<(), Failure> {
    let directory =
        ZipIterable::try_new(&mut input, Default::default()).or(Err(Failure::InvalidInput))?;
    if directory.len() != 3 {
        return Err(Failure::InvalidInput);
    }
    let mut zip = ZipArchive::new(input).or(Err(Failure::InvalidInput))?;
    if zip.has_duplicate_names()
        || zip
            .has_overlapping_entries()
            .or(Err(Failure::InvalidInput))?
        || zip.len() != 3
    {
        return Err(Failure::InvalidInput);
    }
    check_types(&part(&mut zip, TYPES, OPC_BYTES)?)?;
    check_relationship(&part(&mut zip, RELS, OPC_BYTES)?)?;
    let xml = part(&mut zip, MODEL, MODEL_BYTES)?;
    let document = xml_document(&xml, MODEL_NODES)?;
    write_package(output, document.root_element())
}

fn part(zip: &mut ZipArchive<File>, name: &str, limit: u64) -> Result<String, Failure> {
    let entry = zip.by_name(name).or(Err(Failure::InvalidInput))?;
    if !entry.is_file() {
        return Err(Failure::InvalidInput);
    }
    if entry.size() > limit {
        return Err(Failure::Limit);
    }
    let mut data = String::new();
    let size = entry.size();
    let read = entry
        .take(limit + 1)
        .read_to_string(&mut data)
        .or(Err(Failure::InvalidInput))?;
    let read = u64::try_from(read).or(Err(Failure::Limit))?;
    if read > limit {
        return Err(Failure::Limit);
    }
    if read != size {
        return Err(Failure::InvalidInput);
    }
    Ok(data)
}

fn xml_document(text: &str, nodes_limit: u32) -> Result<Document<'_>, Failure> {
    let options = roxmltree::ParsingOptions {
        allow_dtd: false,
        nodes_limit,
        ..Default::default()
    };
    let document = Document::parse_with_options(text, options).map_err(|error| match error {
        roxmltree::Error::NodesLimitReached => Failure::Limit,
        _ => Failure::InvalidInput,
    })?;
    // No processing instructions, comments, or text payloads are required
    // in this format. In particular, no XML stylesheet or metadata survives.
    if document.descendants().any(|node| {
        node.is_pi() || node.is_comment() || node.text().is_some_and(|text| !text.trim().is_empty())
    }) {
        return Err(Failure::InvalidInput);
    }
    Ok(document)
}

fn check_types(xml: &str) -> Result<(), Failure> {
    let doc = xml_document(xml, 24)?;
    let root = doc.root_element();
    element(root, CT_NS, "Types", &[])?;
    let mut defaults = root.children().filter(Node::is_element);
    for (extension, content_type) in [("rels", REL_TYPE), ("model", MODEL_TYPE)] {
        let node = defaults
            .clone()
            .find(|node| node.attribute("Extension") == Some(extension))
            .ok_or(Failure::InvalidInput)?;
        element(node, CT_NS, "Default", &["Extension", "ContentType"])?;
        if node.attribute("ContentType") != Some(content_type)
            || node.children().any(|n| n.is_element())
        {
            return Err(Failure::InvalidInput);
        }
    }
    if defaults.nth(2).is_some() {
        return Err(Failure::InvalidInput);
    }
    Ok(())
}

fn check_relationship(xml: &str) -> Result<(), Failure> {
    let doc = xml_document(xml, 16)?;
    let root = doc.root_element();
    element(root, REL_NS, "Relationships", &[])?;
    let mut children = root.children().filter(Node::is_element);
    let edge = children.next().ok_or(Failure::InvalidInput)?;
    element(edge, REL_NS, "Relationship", &["Id", "Type", "Target"])?;
    if children.next().is_some()
        || edge.children().any(|n| n.is_element())
        || edge.attribute("Id").is_none_or(str::is_empty)
        || edge.attribute("Type") != Some(MODEL_REL)
        || edge.attribute("Target") != Some("/3D/3dmodel.model")
    {
        return Err(Failure::InvalidInput);
    }
    Ok(())
}

fn element(
    node: Node<'_, '_>,
    namespace: &str,
    local: &str,
    allowed: &[&str],
) -> Result<(), Failure> {
    if node.has_tag_name((namespace, local))
        && node
            .attributes()
            .all(|attr| attr.namespace().is_none() && allowed.contains(&attr.name()))
    {
        Ok(())
    } else {
        Err(Failure::InvalidInput)
    }
}

fn write_package(output: File, model: Node<'_, '_>) -> Result<(), Failure> {
    let mut zip = ZipWriter::new(output);
    zip.start_file(TYPES, SimpleFileOptions::default())
        .or(Err(Failure::DiskFull))?;
    zip.write_all(TYPES_XML.as_bytes())
        .or(Err(Failure::DiskFull))?;
    zip.start_file(RELS, SimpleFileOptions::default())
        .or(Err(Failure::DiskFull))?;
    zip.write_all(RELS_XML.as_bytes())
        .or(Err(Failure::DiskFull))?;
    zip.start_file(MODEL, SimpleFileOptions::default())
        .or(Err(Failure::DiskFull))?;
    model::write(model, &mut zip)?;
    zip.finish().or(Err(Failure::DiskFull))?;
    Ok(())
}
