import { listObjects, authorisedUsersFile } from "../common/index.js";
import { getLogger } from "../common/logger.js";
import { getS3Handle, getStoreHandle } from "../common/getS3Handle.js";
import { indexItem, deleteItemFromIndex } from "../common/elastic-index.js";
import { captureException } from "../common/sentry.js";
import { lookupItemByIdentifier, linkItemToUser, getItems } from "../lib/item.js";
import {
    lookupCollectionByIdentifier,
    linkCollectionToUser,
    getCollections,
} from "../lib/collection.js";
import models from "../models/index.js";
import lodashPkg from "lodash";
const { groupBy } = lodashPkg;
import { ROCrate } from "ro-crate";
import { getContext } from "../lib/crate-tools.js";
import path from "path";
const log = getLogger();

export async function getAdminItems({ user, prefix, offset = 0 }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    const limit = 10;

    let myItems = await models.item.findAll({
        where: {},
        include: [{ model: models.user, where: { id: user.id } }],
        attributes: ["identifier"],
    });
    myItems = groupBy(myItems, "identifier");

    let { count: total, rows: items } = await getItems({ offset, limit, match: prefix });

    items = items.map((i) => ({
        ...i.get(),
        connected: myItems[i.identifier]?.length ? true : false,
    }));
    return { items, total };
}

export async function getAdminCollections({ user, prefix, offset = 0 }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    const limit = 10;

    let myCollections = await models.collection.findAll({
        where: {},
        include: [{ model: models.user, where: { id: user.id } }],
        attributes: ["identifier"],
    });
    myCollections = groupBy(myCollections, "identifier");

    let { count: total, rows: collections } = await getCollections({
        offset,
        limit,
        match: prefix,
    });

    collections = collections.map((c) => ({
        ...c.get(),
        connected: myCollections[c.identifier]?.length ? true : false,
    }));

    return { collections, total };
}

export async function importItemsFromStorageIntoTheDb({ user, configuration }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let items =
        (await listObjects({ prefix: `${configuration.api.domain}/workspace/item` })) || [];
    items = items.map((item) => ({ identifier: item.id }));

    // insert any items found on the backend storage not already in the DB
    for (let item of items) {
        await models.item.findOrCreate({
            where: { identifier: item.identifier },
        });
    }

    // ensure all existing items and collections have a publicationStatus
    await models.item.update(
        { publicationStatus: "inProgress" },
        { where: { publicationStatus: null } }
    );
    return {};
}

export async function importCollectionsFromStorageIntoTheDb({ user, configuration }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let collections =
        (await listObjects({ prefix: `${configuration.api.domain}/workspace/collection` })) || [];
    collections = collections.map((collection) => ({ identifier: collection.id }));

    // insert any collections found on the backend storage not already in the DB
    for (let collection of collections) {
        await models.collection.findOrCreate({
            where: { identifier: collection.identifier },
        });
    }

    // ensure all existing items and collections have a publicationStatus
    await models.collection.update(
        { publicationStatus: "inProgress" },
        { where: { publicationStatus: null } }
    );
    return {};
}

export async function connectAdminToItem({ identifier, user }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let item = await lookupItemByIdentifier({ identifier: identifier });
    await linkItemToUser({ itemId: item.id, userId: user.id });
    return {};
}

export async function connectAdminToCollection({ identifier, user }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let collection = await lookupCollectionByIdentifier({ identifier: identifier });
    await linkCollectionToUser({ collectionId: collection.id, userId: user.id });
    return {};
}

export async function getItemsAwaitingReview({ user }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let items = await models.item.findAll({
        where: { publicationStatus: "awaitingReview" },
        attributes: ["identifier", "publicationStatus", "publicationMetadata"],
    });
    if (items) {
        items = items.map((item) => item.get());
        return { items };
    } else {
        return [];
    }
}

export async function getCollectionsAwaitingReview({ user }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let collections = await models.collection.findAll({
        where: { publicationStatus: "awaitingReview" },
        attributes: ["identifier", "publicationStatus", "publicationMetadata"],
    });
    if (collections) {
        collections = collections.map((collection) => collection.get());
        return { collections };
    } else {
        return [];
    }
}

export async function publishObject({ user, type, identifier, configuration }) {
    if (!user.administrator) {
        throw new Error(`User must be an admin`);
    }
    let store = await getStoreHandle({
        id: identifier,
        type,
    });

    let crate;
    try {
        crate = await store.getJSON({ target: "ro-crate-metadata.json" });
        crate = new ROCrate(crate, { array: true });
    } catch (error) {
        console.log(error);
        throw new Error(`Error getting / handling RO Crate file`);
    }
    // cleanup the crate file
    crate.deleteEntity("http://purl.archive.org/language-data-commons/terms#OpenAccess");
    crate.deleteEntity("http://purl.archive.org/language-data-commons/terms#AgreeToTerms");
    crate.deleteEntity("http://purl.archive.org/language-data-commons/terms#AuthorizedAccess");
    crate.deleteEntity("http://purl.archive.org/language-data-commons/terms#AccessControlList");

    // try indexing the content and fail early if the metadata is bad
    try {
        await indexItem({ configuration, item: { identifier, type }, crate: crate.toJSON() });
    } catch (error) {
        log.error(`Unable to index '${type}:${identifier}' for publication: ${error.message}`);
        throw new Error(`The object can't be indexed so it can't be published: ${error.message}`);
    }

    let license;
    if (type === "collection") {
        const collection = await lookupCollectionByIdentifier({ identifier });
        collection.publicationStatus = "published";
        await collection.save();

        // write the metadata into the crate
        license = {
            "@id": configuration.api.license,
            "@type": ["File", "DataReuseLicense"],
            name: "Open (subject to agreeing to Nyingarn access conditions)",
            access: {
                "@id": "http://purl.archive.org/language-data-commons/terms#OpenAccess",
            },
            authorizationWorkflow: [
                { "@id": "http://purl.archive.org/language-data-commons/terms#AgreeToTerms" },
            ],
        };
    } else if (type === "item") {
        const item = await lookupItemByIdentifier({ identifier });
        item.publicationStatus = "published";
        await item.save();

        license = {
            "@id": configuration.api.license,
            "@type": ["File", "DataReuseLicense"],
            name: "Open (subject to agreeing to Nyingarn access conditions)",
            access: {
                "@id": "http://purl.archive.org/language-data-commons/terms#OpenAccess",
            },
            authorizationWorkflow: [
                { "@id": "http://purl.archive.org/language-data-commons/terms#AgreeToTerms" },
            ],
        };
        if (item.publicationMetadata.accessType === "restricted") {
            license.name = "Restricted";
            license.description = item.publicationMetadata.accessNarrative.text;
            license.reviewDate = item.publicationMetadata.accessNarrative?.reviewDate;
            license.access = {
                "@id": "http://purl.archive.org/language-data-commons/terms#AuthorizedAccess",
            };
            license.authorizationWorkflow.push({
                "@id": "http://purl.archive.org/language-data-commons/terms#AccessControlList",
            });
            license.accessControlList = `file://${authorisedUsersFile}`;
        }
    }

    if (crate.getEntity(license["@id"])) crate.deleteEntity(license["@id"]);
    crate.addEntity(license);
    crate.rootDataset.license = license;
    crate.rootDataset.identifier = identifier;
    crate = crate.toJSON();
    crate["@context"] = getContext();

    await store.put({ target: "ro-crate-metadata.json", json: crate });
    await store.put({
        target: configuration.api.license,
        localPath: path.join(`/srv/configuration/${configuration.api.license}`),
        registerFile: false,
    });

    return {};
}

export async function objectRequiresMoreWork({ type, identifier }) {
    let model;
    if (type === "collection") {
        model = await lookupCollectionByIdentifier({ identifier });
    } else if (type === "item") {
        model = await lookupItemByIdentifier({ identifier });
    }
    model.publicationStatus = "needsWork";
    await model.save();
}

export async function depositObjectIntoRepository({
    configuration,
    type,
    identifier,
    version = { metadata: false, images: false, documents: false },
    io = { emit: () => {} },
}) {
    const objectWorkspace = await getStoreHandle({ identifier, type });
    const objectRepository = await getStoreHandle({
        identifier,
        type,
        location: "repository",
    });
    objectRepository.on("copy", (event) => {
        io.emit(`deposit-${type}`, { msg: `Batch: ${event.msg}`, date: event.date });
    });

    const repositoryObjectExists = await objectRepository.exists();
    if (!repositoryObjectExists) {
        // create the object location in the repo
        io.emit(`deposit-${type}`, {
            msg: `Creating the ${type} in the repository`,
            date: new Date(),
        });
        await objectRepository.createObject();
        let { bucket } = await getS3Handle();

        // on first create - remove the metadata file so that no matter what,
        //  it won't get versioned
        await bucket.removeObjects({
            keys: [path.join(objectRepository.objectPath, "ro-crate-metadata.json")],
        });
    }

    // copy over all of the files from the workspace entry
    let resources = await objectWorkspace.listResources();
    resources = resources
        .filter((resource) => !resource.Key.match(/nocfl.*/))
        .map((resource) => {
            let versionFile = false;
            // version metadata ?
            if (resource.Key === "ro-crate-metadata.json" && version.metadata) {
                versionFile = true;
            } else {
                let extension = path.extname(resource.Key).replace(/\./, "");
                if (extension === "xml" && version.documents) {
                    versionFile = true;
                } else if (version.images) {
                    versionFile = true;
                }
            }

            return {
                target: resource.Key,
                source: objectWorkspace.resolvePath({ path: resource.Key }),
                version: versionFile,
            };
        });
    io.emit(`deposit-${type}`, {
        msg: `Copying ${type} resources to the repository`,
        date: new Date(),
    });
    try {
        await objectRepository.copy({ batch: resources });
    } catch (error) {
        console.error(error);
        captureException(error, { extra: { type, identifier } });
    }

    // NOTE: Disabled on purpose. If you want to remove the item from the workspace
    //   datastore when it gets deposited into the repo then uncomment the following code.
    // delete the files from the workspace entry
    // io.emit(`deposit-${type}`, {
    //     msg: `Removing the ${type} from the workspace`,
    //     date: new Date(),
    // });
    // await objectWorkspace.removeObject();

    // register the repository item in the database
    let item = await models.repoitem.findOrCreate({
        where: { identifier, type },
        default: { identifier, type },
    });
    item = item[0];

    // setup the metadata in the db
    try {
        await setRepositoryItemMetadata({ configuration, item, store: objectRepository });
    } catch (error) {
        console.error(error);
        captureException(error, { extra: { type, identifier } });
    }
}

export async function restoreObjectIntoWorkspace({ type, identifier, io = { emit: () => {} } }) {
    const objectWorkspace = await getStoreHandle({ identifier, type });
    const objectRepository = await getStoreHandle({
        identifier,
        type,
        location: "repository",
    });
    objectWorkspace.on("copy", (event) => {
        io.emit(`restore-${type}`, { msg: `Batch: ${event.msg}`, date: event.date });
    });

    const workspaceObjectExists = await objectWorkspace.exists();
    if (!workspaceObjectExists) {
        // create the object location in the workspace storage
        io.emit(`restore-${type}`, {
            msg: `Creating the ${type} in the workspace`,
            date: new Date(),
        });
        await objectWorkspace.createObject();
        let { bucket } = await getS3Handle();

        // on first create - remove the metadata file so that not matter what,
        //  it won't get versioned
        await bucket.removeObjects({
            keys: [path.join(objectWorkspace.objectPath, "ro-crate-metadata.json")],
        });
    }

    // copy over all non versioned files from the repository entry
    let resources = await objectRepository.listResources();
    resources = resources
        .filter((resource) => !resource.Key.match(/nocfl.*/))
        .filter((resource) => {
            return !resource.Key.match(
                /.*\.v\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d:[0-5]\d\.\d+([+-][0-2]\d:[0-5]\d|Z).*/
            );
        })
        .map((resource) => {
            return {
                target: resource.Key,
                source: objectRepository.resolvePath({ path: resource.Key }),
            };
        });

    io.emit(`restore-${type}`, {
        msg: `Copying ${type} resources to the workspace`,
        date: new Date(),
    });
    await objectWorkspace.copy({ batch: resources });
    resources = await objectWorkspace.listResources();
}

export async function setRepositoryItemMetadata({ configuration, item, store }) {
    const { identifier, type } = item;

    let crate;
    try {
        crate = await store.getJSON({ target: "ro-crate-metadata.json" });
        crate = new ROCrate(crate, { array: true });
    } catch (error) {
        console.log(error);
        throw new Error(`Error getting / handling RO Crate file`);
    }

    try {
        let license = crate.getEntity(configuration.api.license);
        let openAccess;
        let accessControlList;
        let accessNarrative;
        let reviewDate;
        if (!license) {
            console.log(`no license found - setting to closed`);
            openAccess = false;
            accessControlList = null;
            accessNarrative = null;
            reviewDate = null;
        } else {
            openAccess = false;
            accessControlList = null;
            accessNarrative = null;
            reviewDate = null;
            if (license?.access?.[0]?.["@id"]?.match(/OpenAccess/)) {
                openAccess = true;
            } else {
                accessNarrative = license.description.join("\n");
                reviewDate = license?.reviewDate?.[0];
                accessControlList = await store.getJSON({ target: authorisedUsersFile });
            }
        }

        item.openAccess = openAccess;
        item.accessNarrative = accessNarrative ?? null;
        item.reviewDate = reviewDate ?? null;
        item.accessControlList = accessControlList ?? null;
        await item.save();

        // index the item data in the repository
        await indexItem({
            location: "repository",
            configuration,
            item: { identifier, type },
            crate: crate.toJSON(),
        });
    } catch (error) {
        console.log(error);
        log.error(`There was an issue depositing '${type}:${identifier}: ${error.message}`);
        captureException(error, { extra: { type, identifier } });
        item.openAccess = false;
        item.accessNarrative = "Error depositing item. Automatically set to restricted.";
        item.accessControlList = [];
        await item.save();
    }
}

export async function deleteItemFromRepository({ type, identifier, configuration }) {
    // restore the object from the repo back into the workspace
    await restoreObjectIntoWorkspace({ type: "item", identifier });

    //  delete the item from the storage
    const objectRepository = await getStoreHandle({
        identifier,
        type,
        location: "repository",
    });
    await objectRepository.removeObject();

    //  delete it from elastic
    await deleteItemFromIndex({
        location: "repository",
        item: { identifier, type },
        configuration,
    });

    //  delete it from the db
    await models.repoitem.destroy({ where: { identifier, type } });
}
