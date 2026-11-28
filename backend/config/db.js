const mongoose = require('mongoose');

let connectPromise = null;

const connectDB = async () => {
    if (mongoose.connection.readyState === 1) {
        return mongoose.connection;
    }

    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI environment variable is required');
    }

    if (!connectPromise) {
        connectPromise = mongoose
            .connect(process.env.MONGO_URI, {
                serverSelectionTimeoutMS: 5000
            })
            .then((conn) => {
                console.log('MongoDB connected');
                return conn;
            })
            .catch((err) => {
                connectPromise = null;
                throw err;
            });
    }

    return connectPromise;
};

module.exports = connectDB;